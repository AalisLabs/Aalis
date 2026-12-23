import { join } from 'node:path';
import {
  type CommandLimits,
  matchesRule,
  type PathRule,
  type ProtectedLists,
  type Reach,
  type ReachCredential,
  type ReachDecision,
  type ReachInput,
  type ReachService,
  resolveReach,
} from '../../packages/api-reach/src/index.js';
import { issueCredential } from '../../packages/plugin-reach/src/credential.js';
import {
  type GuardContext,
  type GuardList,
  guardField,
  guardRules,
  type ReachPaths,
} from '../../packages/plugin-reach/src/guards.js';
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

/** 部署：触及插件激活时按它现算内置类别；存储根在数据目录下同名的目录 */
export type Deployment = Omit<GuardContext, 'rootPath'>;

/** 部署加上存储根的位置（数据目录下同名的目录），交给 guardRules */
export const contextOf = (deployment: Deployment): GuardContext => ({
  ...deployment,
  rootPath: async root => join(deployment.paths.data, root),
});

/** 一项配置的默认（这个系统上的内置类别全勾）换成的规则 */
const defaultRules = (list: GuardList, deployment: Deployment) =>
  guardRules(list, guardField(list, deployment.platform).default, contextOf(deployment));

/** 两张清单：触及插件两项配置的默认 */
export async function listsOf(deployment: Deployment): Promise<ProtectedLists> {
  return {
    platform: deployment.platform,
    guardReadWrite: await defaultRules('guardReadWrite', deployment),
    guardWrite: await defaultRules('guardWrite', deployment),
  };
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
export const DEFAULT_HOME = PATHS.workspace;

/** 命令的上限：属性 limited 的档位带上（量大小的目录在本会话临时区） */
export const LIMITS: CommandLimits = {
  seconds: 1800,
  cpuSeconds: 600,
  bytes: 1024 * 1024 * 1024,
  entries: 50_000,
  folders: [SESSION_TMP],
};

/** 项目工作区：主目录是登记的目录；附加可写目录与仓库的 git 目录 */
export const PROJECT = {
  home: '/u/code/proj',
  extraRoots: ['/u/extra'],
  gitDirs: ['/u/code/proj/.git'],
} satisfies Partial<ReachInput>;

/** 默认工作区、工作区档、越界要问、联网按档位；overrides 改其中几项 */
export function reachOf(overrides: Partial<ReachInput> = {}): Reach {
  return resolveReach({
    tier: 'workspace',
    onBoundary: 'ask',
    network: 'tier',
    home: DEFAULT_HOME,
    extraRoots: [],
    gitDirs: [],
    guardOnlyGitDirs: [],
    sessionTmp: SESSION_TMP,
    proxy: PROXY,
    sharedReadRoots: [],
    limits: LIMITS,
    lists: LISTS,
    ...overrides,
  });
}

/** 判定写成一个短码，表驱动的用例按它比对：allow、ask:<原因>、refuse:<原因>（要人批时直接拒绝）、deny:<规则> */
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
 * 全机档的一张真凭据：命令在宿主上跑，读写一律放行，路径原样当真实路径。只关心存储与检查点、不关心判定的用例拿它开本机文件视图
 */
export function fullCredential(): ReachCredential {
  return issueCredential(() => reachOf({ tier: 'full' }), {
    npmrc: `${USER}/.npmrc`,
    instancePrefix: 'AALIS_',
    owner: true,
    baseEnv: async () => ({}),
    canonical: async path => path,
    noSandbox: () => undefined,
    expectWrite: () => () => {},
    touched: () => undefined,
  });
}

/** 凭据此刻许不许读写这个路径 */
export const allows = async (
  credential: ReachCredential,
  ...args: Parameters<ReachCredential['permitted']>
): Promise<boolean> => (await credential.permitted(...args)) !== undefined;

/** 只放行 home 的隔离档凭据：别处的写要逐项批，批了写不等于批了读；canonical 缺省把路径原样当真实路径 */
export function isolatedCredential(home: string, canonical = async (path: string) => path): ReachCredential {
  return issueCredential(() => reachOf({ tier: 'isolated', home }), {
    npmrc: `${USER}/.npmrc`,
    instancePrefix: 'AALIS_',
    owner: true,
    baseEnv: async () => ({}),
    canonical,
    noSandbox: () => undefined,
    expectWrite: () => () => {},
    touched: () => undefined,
  });
}

/**
 * 放行一切的触及服务替身：凭据照真的一样把每个目标交给 approveFor，判定都在范围内、不用问（执行守卫照常按范围内门槛与确认
 * 判）；档位报工作区档、要人批时问、不免确认。只关心工具自身行为、不关心判定的用例拿它
 */
export const passingReach = {
  forCall: async () =>
    ({
      require: async (requests, approve) => {
        if (!approve) return { allowed: true };
        const verdict = await approve(requests.map(() => ({ ok: true, inRange: true })));
        return verdict.ok ? { allowed: true } : { allowed: false, message: toSource(verdict.reason) };
      },
    }) as Pick<ReachCredential, 'require'> as ReachCredential,
  boundaryOf: () => ({ tier: 'workspace', onBoundary: 'ask', noConfirm: false }),
  shareReadRoot: () => () => {},
} as Pick<ReachService, 'forCall' | 'boundaryOf' | 'shareReadRoot'> as ReachService;
