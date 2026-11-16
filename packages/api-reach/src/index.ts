/**
 * @aalis/api-reach — 触及契约
 *
 * 一次工具调用最多能触及本机的什么：先按这一轮的主体定上限，主体是 owner 的有本地效果，不看会话的受众（主体见权限服务的
 * principalOf；不挂在会话树上的子会话除外，见 ReachService.forCall）；再按档位收窄。本包只有类型与纯函数：
 * - 档位与越界策略；
 * - `resolveReach` 解析出一份触及，`judgeReach` 判一个目标放行、问或拒；
 * - `protectedLists` 生成宿主控制面、持久化与自动执行落点、拒读清单三张清单，`withRealRoots` 按真实路径补上链接出去的根，
 *   工具边界与沙箱用同一份；
 * - `sandboxPolicyOf` 按触及生成沙箱策略；
 * - 触及凭据 `ReachCredential` 的类型与品牌符号：凭据只由触及插件构造，工具从调用上下文取得后转交；
 * - 触及服务 `reach`：按一次工具调用签发凭据，给出会话的主目录（`homeOf`）；
 * - 判人给的一个目录能不能当项目工作区（`checkDir`，结果 `DirCheck`），给会话增删附加目录（`addDir`、`removeDir`）。
 *
 * 路径一律是真实路径：符号链接已解开；目标不存在时，取最近存在的祖先的真实路径，再接上后面不存在的各段。由调用方取好再交进来。
 * `checkDir`、`addDir`、`removeDir` 例外：收的是人给的写法。
 */

import type { OriginTurn } from '@aalis/api-authority';
import { DATA_DIR_NAME, type HostPaths } from '@aalis/api-host-paths';
import { defineService } from '@aalis/core';
import type { TextRef } from '@aalis/schema-i18n';

// ════════════════════════════════════════════════════════════
// 档位
// ════════════════════════════════════════════════════════════

/** 权限四档，从低到高：只读、修改确认、工作区、全权 */
export const ACCESS_TIERS = ['readonly', 'confirm', 'workspace', 'full'] as const;
export type AccessTier = (typeof ACCESS_TIERS)[number];

/**
 * 越界策略：需要问的时候在场就问、不在场按拒绝（ask），或一律直接拒绝（deny）。对修改确认档不起作用，那一档本身就是逐步确认
 */
export type BoundaryPolicy = 'ask' | 'deny';

// ════════════════════════════════════════════════════════════
// 路径规则与三张清单
// ════════════════════════════════════════════════════════════

/**
 * 路径匹配，三种：
 * - `path`：这个路径与它下面的全部；
 * - `pattern`：对整条路径的正则（源码）；
 * - `under` 加 `rest`：只看 under 这个目录与它下面的，`rest` 是对去掉 under 之后余下那一截的正则（就是它时是空串，否则
 *   以斜杠开头）。要锚在某个目录上的正则用这一种给，不把路径拼进 `pattern`：目录才能按真实路径补（withRealRoots）。
 *
 * 正则只用锚点、字符类、分组与选择、量词，沙箱的生成器才翻译得了。macOS 与 Windows 上不分大小写，Windows 上反斜杠按斜杠比较
 */
export type PathMatcher =
  | { readonly path: string }
  | { readonly pattern: string }
  | { readonly under: string; readonly rest: string };

/** 清单里的一条：命中 matcher 且不在 except 里 */
export type PathRule = PathMatcher & { readonly except?: readonly PathMatcher[] };

/** 路径落在这条规则里：命中它、且不在它的例外里 */
export function matchesRule(rule: PathRule, path: string, platform: NodeJS.Platform): boolean {
  return hit(rule, path, platform) && !rule.except?.some(matcher => hit(matcher, path, platform));
}

function hit(matcher: PathMatcher, path: string, platform: NodeJS.Platform): boolean {
  const key = keyOf(path, platform);
  const matches = (source: string, text: string) => new RegExp(source, foldsCase(platform) ? 'i' : '').test(text);
  if ('pattern' in matcher) return matches(matcher.pattern, key);
  if ('path' in matcher) return below(keyOf(matcher.path, platform), key) !== undefined;
  const rest = below(keyOf(matcher.under, platform), key);
  return rest !== undefined && matches(matcher.rest, rest);
}

/** key 是 root 或在它下面时，去掉 root 之后余下的那一截（空串，或以斜杠开头）；不在它下面时为 undefined */
function below(root: string, key: string): string | undefined {
  if (key === root) return '';
  const prefix = root.endsWith('/') ? root : `${root}/`;
  return key.startsWith(prefix) ? key.slice(prefix.length - 1) : undefined;
}

const foldsCase = (platform: NodeJS.Platform) => platform === 'darwin' || platform === 'win32';
const slash = (path: string, platform: NodeJS.Platform) => (platform === 'win32' ? path.replaceAll('\\', '/') : path);
const keyOf = (path: string, platform: NodeJS.Platform) =>
  foldsCase(platform) ? slash(path, platform).toLowerCase() : slash(path, platform);

export interface ProtectedListsInput {
  /** 数据目录布局 */
  readonly paths: HostPaths;
  /** 操作系统用户的主目录 */
  readonly userHome: string;
  readonly platform: NodeJS.Platform;
  /** 安装集的形态：源码形态下有 packages/；npm 形态是 create-aalis 生成的项目 */
  readonly form: 'source' | 'npm';
  /** 安装集以外、守护进程加载了代码的目录，如经链接装进来的插件 */
  readonly codeDirs: readonly string[];
  /** 守护进程的入口文件（启动脚本的真实路径），取不到时不给；只在 npm 形态下归宿主控制面 */
  readonly entry?: string;
}

export interface ProtectedLists {
  readonly platform: NodeJS.Platform;
  /** 宿主控制面：任何档位都拒绝写，不可申请 */
  readonly control: readonly PathRule[];
  /**
   * 持久化与自动执行落点：只读与工作区档按越界策略问或拒，修改确认档问，全权写入并记审计。装着落点的目录本身也算，
   * 免得在别处摆好整棵子树再改名到位。伪装裸仓库要的 HEAD 与不叫 .git 的 git 目录由触及按它的 git 目录补上
   */
  readonly landing: readonly PathRule[];
  /** 拒读清单：工具边界在任何档位都拒读，沙箱里同样读不到；在宿主上执行的命令（全权、修改确认，以及批准过的宿主执行）约束不到 */
  readonly denyRead: readonly PathRule[];
}

const MAC_BROWSERS = [
  'Library/Application Support/Google',
  'Library/Application Support/Chromium',
  'Library/Application Support/BraveSoftware',
  'Library/Application Support/Microsoft Edge',
  'Library/Application Support/Microsoft Edge Beta',
  'Library/Application Support/Microsoft Edge Dev',
  'Library/Application Support/Microsoft Edge Canary',
  'Library/Application Support/Firefox',
  'Library/Application Support/Vivaldi',
  'Library/Application Support/Arc',
  'Library/Application Support/com.operasoftware.Opera',
  'Library/Application Support/com.operasoftware.OperaGX',
  'Library/Safari',
  'Library/Containers/com.apple.Safari',
  'Library/Cookies',
];

const LINUX_BROWSERS = [
  '.config/google-chrome',
  '.config/google-chrome-beta',
  '.config/google-chrome-unstable',
  '.config/chromium',
  '.config/BraveSoftware',
  '.config/microsoft-edge',
  '.config/microsoft-edge-beta',
  '.config/microsoft-edge-dev',
  '.config/vivaldi',
  '.config/opera',
  '.mozilla',
  'snap/firefox',
  'snap/chromium',
  'snap/brave',
  // Flatpak 装的浏览器
  '.var/app/org.mozilla.firefox',
  '.var/app/com.google.Chrome',
  '.var/app/org.chromium.Chromium',
  '.var/app/com.brave.Browser',
  '.var/app/com.microsoft.Edge',
];

/**
 * git 目录里的落点（接在 git 目录后面）：钩子、配置、commondir（git 把它指向的目录当共用目录，配置与钩子都从那里取）；
 * 子模块的名字可以带斜杠、可以嵌套，按目录名列不全，modules 整棵都算；worktree 的管理目录本身也算，免得整棵改名到位
 */
const GIT_DIR_LANDING = '(hooks(/|$)|config$|(.+/)?(config\\.worktree|commondir)$|modules(/|$)|worktrees(/[^/]+)?$)';

/** 按数据目录布局、用户主目录与平台生成三张清单 */
export function protectedLists(input: ProtectedListsInput): ProtectedLists {
  const { paths, platform } = input;
  const mac = platform === 'darwin';
  const linux = platform === 'linux';
  // 用户主目录是根目录（容器里常见）时拼出的是 /.ssh，不是 //.ssh
  const userHome = input.userHome.replace(/\/+$/, '');
  const inUserHome = (...rels: string[]): PathRule[] => rels.map(rel => ({ path: `${userHome}/${rel}` }));
  /** 任何目录下的同名条目 */
  const named = (tail: string): PathRule => ({ pattern: `/${tail}` });
  return {
    platform,
    control: [
      // 数据目录下除默认工作区、聊天窗口的文件夹、临时区与 self（归落点）以外的全部。主配置与 secrets.yaml 常链接到别处
      // （dotfiles 仓库），另以它们为根各列一条，才能按真实路径补上（withRealRoots）
      { path: paths.data, except: [paths.workspace, paths.places, paths.tmp, paths.self].map(path => ({ path })) },
      { path: paths.config },
      { path: paths.secrets },
      // 守护进程加载的代码：安装集的依赖与构建产物（源码形态下另有各包的），以及安装集以外加载的插件
      { path: `${paths.app}/node_modules` },
      { path: `${paths.app}/dist` },
      { under: paths.app, rest: '^/packages/[^/]+/(dist|node_modules)(/|$)' },
      ...input.codeDirs.map(path => ({ path })),
      // npm 形态：每次启动在宿主上执行的入口，与插件发现读依赖的 package.json（源码形态下它们是在改的源码）
      ...(input.form === 'npm'
        ? [{ path: `${paths.app}/package.json` }, ...(input.entry ? [{ path: input.entry }] : [])]
        : []),
    ],
    landing: [
      // self：存下来就会自己生效的内容（人设、技能等），整个目录都算
      { path: paths.self },
      // git：.git 本身（子模块工作树里文件形式的也是），与它里面的落点
      named(`\\.git($|/${GIT_DIR_LANDING})`),
      // shell 与登录
      ...inUserHome(
        '.profile',
        '.bashrc',
        '.bash_profile',
        '.bash_login',
        '.bash_logout',
        '.zshenv',
        '.zprofile',
        '.zshrc',
        '.zlogin',
        '.zlogout',
        '.kshrc',
        '.cshrc',
        '.tcshrc',
        '.login',
        '.logout',
        '.config/fish',
        '.ssh',
        '.gitconfig',
        '.config/git',
      ),
      ...(mac ? inUserHome('Library/LaunchAgents') : []),
      ...(linux ? inUserHome('.config/systemd/user', '.config/autostart') : []),
      // 装着上面这些的目录本身
      ...['.config', ...(linux ? ['.config/systemd'] : []), ...(mac ? ['Library'] : [])].map(rel => ({
        under: `${userHome}/${rel}`,
        rest: '^$',
      })),
      // 项目里会被工具自动执行的配置，其他代理与编辑器的可执行配置
      named('\\.envrc$'),
      named('\\.(vscode|claude|cursor|codex)$'),
      named('\\.vscode/(tasks|settings)\\.json$'),
      named('[^/]*\\.code-workspace$'),
      named('\\.husky(/|$)'),
      named('\\.pre-commit-config\\.yaml$'),
      named('\\.claude/settings(\\.local)?\\.json$'),
      named('\\.mcp\\.json$'),
      named('\\.cursor/(hooks|mcp|permissions|sandbox|cli)\\.json$'),
      named('\\.codex/(config\\.toml|hooks\\.json)$'),
      named('\\.codex/(rules|hooks)(/|$)'),
      // 项目指令与项目级设置；实例数据目录自己也可能叫 .aalis，不算，但它里面（如默认工作区里的项目）再出现的照样算
      named('(AALIS|AGENTS)\\.md$'),
      { pattern: '/\\.aalis(/|$)', except: [{ path: paths.data }] },
      { under: paths.data, rest: '^/.+/\\.aalis(/|$)' },
    ],
    denyRead: [
      // 数据目录下只放行默认工作区、聊天窗口的文件夹、self 三个目录整个、本实例的日志与主配置；本会话临时区由触及按会话
      // 放回。secrets.yaml 另列一条，理由同宿主控制面
      {
        path: paths.data,
        except: [paths.workspace, paths.places, paths.self, paths.logs, paths.config].map(path => ({ path })),
      },
      { path: paths.secrets },
      // 同一部署下其他实例的数据目录：部署目录下缺省的 data/ 与别的 profile 的 data-<名>/
      { under: paths.app, rest: `^/${DATA_DIR_NAME}(-[^/]*)?(/|$)`, except: [{ path: paths.data }] },
      // 凭据
      ...inUserHome(
        '.ssh',
        '.aws',
        '.config/gh',
        '.gnupg',
        '.npmrc',
        '.netrc',
        '.git-credentials',
        '.docker/config.json',
        '.kube/config',
      ),
      ...(mac ? inUserHome('Library/Keychains') : []),
      { pattern: '/\\.env[^/]*(/|$)', except: [{ pattern: '/\\.env\\.(example|sample|template)$' }] },
      // 浏览器的配置与数据
      ...(mac ? inUserHome(...MAC_BROWSERS) : []),
      ...(linux ? inUserHome(...LINUX_BROWSERS) : []),
    ],
  };
}

/**
 * 按真实路径补一份，路径上有符号链接（`realOf` 给出的真实路径与写法不同）的才补：
 * - 以具体路径为根的规则：按真实路径再加一份同样的规则，根下的例外随根挪过去；
 * - 按正则写的规则：例外里以具体路径给的再加一项真实路径（正则按真实路径也中的时候，例外才对得上）；只看某个目录下面的
 *   （`under`），另按那个目录的真实路径再加一份，例外与原来那份相同。
 *
 * 真实路径由调用方在激活时取好，取不到的不给；激活之后链接改指向不跟踪
 */
export function withRealRoots(lists: ProtectedLists, realOf: (path: string) => string | undefined): ProtectedLists {
  const { platform } = lists;
  /** 真实路径；取不到、与写法是同一个路径时为 undefined */
  const elsewhere = (path: string) => {
    const real = realOf(path);
    return real === undefined || keyOf(real, platform) === keyOf(path, platform) ? undefined : real;
  };
  const expand = (rules: readonly PathRule[]) =>
    rules.flatMap((rule): PathRule[] => {
      if (!('path' in rule)) {
        const extra = (rule.except ?? []).flatMap((matcher): PathMatcher[] => {
          const real = 'path' in matcher ? elsewhere(matcher.path) : undefined;
          return real === undefined ? [] : [{ path: real }];
        });
        const widened = extra.length > 0 ? { ...rule, except: [...(rule.except ?? []), ...extra] } : rule;
        const under = 'under' in widened ? elsewhere(widened.under) : undefined;
        return under === undefined ? [widened] : [widened, { ...widened, under }];
      }
      const root = rule.path;
      const real = elsewhere(root);
      if (real === undefined) return [rule];
      const moved = (matcher: PathMatcher): PathMatcher =>
        'path' in matcher && hit({ path: root }, matcher.path, platform)
          ? { path: real + matcher.path.slice(root.length) }
          : matcher;
      return [rule, { path: real, ...(rule.except && { except: rule.except.map(moved) }) }];
    });
  return { ...lists, control: expand(lists.control), landing: expand(lists.landing), denyRead: expand(lists.denyRead) };
}

// ════════════════════════════════════════════════════════════
// 触及
// ════════════════════════════════════════════════════════════

/** 发起这一轮的主体（权限服务的 principalOf） */
export type ReachPrincipal = 'owner' | 'other';

export interface ReachInput {
  readonly principal: ReachPrincipal;
  /** 生效的档位与越界策略（子会话取根会话的） */
  readonly tier: AccessTier;
  readonly onBoundary: BoundaryPolicy;
  /** 场所的主目录，即场所的文件夹：窗口是它在场所目录下的文件夹，默认工作区是默认工作区目录，项目工作区是登记的目录 */
  readonly place: { readonly home: string };
  /** 根会话的附加可写目录 */
  readonly extraRoots: readonly string[];
  /** 本会话树建的 worktree */
  readonly worktrees: readonly string[];
  /** 主目录、附加目录与 worktree 所在仓库的 git 目录（common dir）：工作区档可写，落点除外 */
  readonly gitDirs: readonly string[];
  /** 本会话临时区 */
  readonly sessionTmp: string;
  /** 沙箱里拒连的本机端口 */
  readonly localPorts: readonly number[];
  readonly lists: ProtectedLists;
  readonly paths: HostPaths;
}

/**
 * 有本地效果的触及：只有主体是 owner 的调用才有（续做与子任务的类别随发起它的那一轮，主体按这次调用的授权身份）
 */
export interface LocalReach {
  /** 命令在哪执行：只读与工作区档在沙箱里，修改确认与全权在宿主上 */
  readonly exec: 'sandbox' | 'host';
  readonly tier: AccessTier;
  readonly onBoundary: BoundaryPolicy;
  /** 场所的主目录 */
  readonly home: string;
  readonly sessionTmp: string;
  /** 工作区档的可写范围：场所的主目录、附加可写目录、本会话树建的 worktree；其余档位为空 */
  readonly workRoots: readonly string[];
  /**
   * 沙箱两档不问就能写的根：只读档只有本会话临时区；工作区档是 workRoots、仓库的 git 目录与本会话临时区。
   * 修改确认与全权为空
   */
  readonly writable: readonly string[];
  readonly localPorts: readonly number[];
  /** 这份触及的三张清单：落点按仓库的 git 目录补上（见 resolveReach） */
  readonly lists: ProtectedLists;
}

/** 一份触及：没有本地效果时读写执行一律拒，联网交给资格轴 */
export type Reach = { readonly exec: 'none' } | LocalReach;

const NO_LOCAL: Reach = Object.freeze({ exec: 'none' });

/**
 * 解析触及：只有主体是 owner 的一轮有本地效果。落点按这份触及的 git 目录补上：git 目录不一定叫 .git（裸仓库、分开放的
 * git 目录），它本身与它里面的落点照样拦；伪装裸仓库要的 HEAD 是落点，.git 与这些 git 目录里的除外
 */
export function resolveReach(input: ReachInput): Reach {
  if (input.principal === 'other') return NO_LOCAL;
  const { tier } = input;
  const { home } = input.place;
  const workRoots = tier === 'workspace' ? [...new Set([home, ...input.extraRoots, ...input.worktrees])] : [];
  const writable =
    tier === 'workspace'
      ? [...new Set([...workRoots, ...input.gitDirs, input.sessionTmp])]
      : tier === 'readonly'
        ? [input.sessionTmp]
        : [];
  const landing = [
    ...input.lists.landing,
    { pattern: '/HEAD$', except: [{ pattern: '/\\.git/' }, ...input.gitDirs.map(path => ({ path }))] },
    ...input.gitDirs.map(dir => ({ under: dir, rest: `^($|/${GIT_DIR_LANDING})` })),
  ];
  return {
    exec: tier === 'readonly' || tier === 'workspace' ? 'sandbox' : 'host',
    tier,
    onBoundary: input.onBoundary,
    home,
    sessionTmp: input.sessionTmp,
    workRoots,
    writable,
    localPorts: input.localPorts,
    lists: { ...input.lists, landing },
  };
}

/**
 * 要判的一个目标：读写的真实路径；写一份编排定义（按 id，不是路径）；执行一条命令（host 为要在沙箱外执行）；
 * 联网（模型给的任意网址、要联网的命令、插件固定的服务商）
 */
export type ReachRequest =
  | { readonly effect: 'read' | 'write'; readonly path: string }
  | { readonly effect: 'write'; readonly workflow: string }
  | { readonly effect: 'exec'; readonly host: boolean }
  | { readonly effect: 'network'; readonly via: 'url' | 'command' | 'provider' };

/** 要问的原因：修改确认档、越界（范围外写、宿主执行、只读档联网）、写落点 */
export type ReachAskReason =
  | { readonly kind: 'tier' }
  | { readonly kind: 'boundary'; readonly target: 'write-path' | 'host-exec' | 'network' }
  | { readonly kind: 'landing' };

/**
 * 判定：放行（全权写落点另带 landing，要记审计）；问；拒——没有本地效果、宿主控制面与拒读清单不可申请，
 * 越界策略为拒的带着本来要问的原因
 */
export type ReachDecision =
  | { readonly verdict: 'allow'; readonly landing?: true }
  | { readonly verdict: 'ask'; readonly reason: ReachAskReason }
  | { readonly verdict: 'deny'; readonly rule: 'no-local-effect' | 'control-plane' | 'deny-read' }
  | { readonly verdict: 'deny'; readonly rule: 'boundary-policy'; readonly reason: ReachAskReason };

const ALLOW: ReachDecision = { verdict: 'allow' };
const TIER: ReachAskReason = { kind: 'tier' };
const LANDING: ReachAskReason = { kind: 'landing' };
const WRITE_PATH: ReachAskReason = { kind: 'boundary', target: 'write-path' };

/** 判一个目标放行、问或拒 */
export function judgeReach(reach: Reach, request: ReachRequest): ReachDecision {
  if (reach.exec === 'none') return request.effect === 'network' ? ALLOW : { verdict: 'deny', rule: 'no-local-effect' };
  const { tier, lists } = reach;
  const ask = (reason: ReachAskReason): ReachDecision =>
    tier !== 'confirm' && reach.onBoundary === 'deny'
      ? { verdict: 'deny', rule: 'boundary-policy', reason }
      : { verdict: 'ask', reason };
  const within = (root: string, path: string) => matchesRule({ path: root }, path, lists.platform);
  const listed = (rules: readonly PathRule[], path: string) =>
    rules.some(rule => matchesRule(rule, path, lists.platform));
  switch (request.effect) {
    case 'read':
      return within(reach.sessionTmp, request.path) || !listed(lists.denyRead, request.path)
        ? ALLOW
        : { verdict: 'deny', rule: 'deny-read' };
    case 'exec':
      if (tier === 'full') return ALLOW;
      if (tier === 'confirm') return ask(TIER);
      return request.host ? ask({ kind: 'boundary', target: 'host-exec' }) : ALLOW;
    case 'network':
      return tier === 'readonly' ? ask({ kind: 'boundary', target: 'network' }) : ALLOW;
    case 'write':
      if ('path' in request) {
        const { path } = request;
        if (listed(lists.control, path)) return { verdict: 'deny', rule: 'control-plane' };
        if (listed(lists.landing, path)) return tier === 'full' ? { verdict: 'allow', landing: true } : ask(LANDING);
        if (tier === 'full') return ALLOW;
        if (tier === 'confirm') return ask(TIER);
        return reach.writable.some(root => within(root, path)) ? ALLOW : ask(WRITE_PATH);
      }
      // 编排定义：与工作区档的可写范围同等
      if (tier === 'confirm') return ask(TIER);
      return tier === 'readonly' ? ask(WRITE_PATH) : ALLOW;
  }
}

// ════════════════════════════════════════════════════════════
// 沙箱策略
// ════════════════════════════════════════════════════════════

/**
 * 沙箱策略：只由触及生成，工具不自己拼。各段的先后（后面的压过前面的），生成器照这个顺序翻译：
 * - 读：默认可读 → readDeny 拒 → readAllowWithin 放回；
 * - 写：默认拒 → write 放 → writeDeny 拒 → writeExceptions 放回 → controlDeny 拒。
 */
export interface SandboxPolicy {
  /** 拒读清单（规则自带例外） */
  readonly readDeny: readonly PathRule[];
  /** 拒读之后放回：本会话临时区 */
  readonly readAllowWithin: readonly string[];
  /** 可写的根，含这条命令批准过的范围外写 */
  readonly write: readonly string[];
  /** 落点拒写 */
  readonly writeDeny: readonly PathRule[];
  /** 拒写之后放回：锚定在可写范围各根下的项目内 node_modules，与这条命令按落点批准过的确切路径 */
  readonly writeExceptions: readonly PathRule[];
  /** 宿主控制面拒写，排在所有放行与例外之后 */
  readonly controlDeny: readonly PathRule[];
  /** on：IP 出网，减去 localPorts */
  readonly network: 'off' | 'on';
  /** 拒连的本机端口 */
  readonly localPorts: readonly number[];
  /** 可连的 unix socket 所在的目录：可写范围与本会话临时区，其余一律拒连，与 network 无关 */
  readonly unixSockets: readonly string[];
}

/** 这条命令批准过的提权：按批准时的原因分开放，批准一个目录不连带放回它下面的落点 */
export interface SandboxGrants {
  /** 按范围外写批准的路径：并进可写的根，其下的落点照样拒写 */
  readonly writePaths?: readonly string[];
  /** 按落点批准的路径：在拒写之后只放回这一个确切路径 */
  readonly landingPaths?: readonly string[];
  readonly network?: boolean;
}

/** 按触及生成这条命令的沙箱策略；命令不在沙箱里执行的触及（没有本地效果、修改确认、全权）没有沙箱策略 */
export function sandboxPolicyOf(reach: Reach, grants: SandboxGrants = {}): SandboxPolicy {
  if (reach.exec !== 'sandbox') throw new Error(`这次调用的命令不在沙箱里执行（${reach.exec}），没有沙箱策略`);
  return {
    readDeny: reach.lists.denyRead,
    readAllowWithin: [reach.sessionTmp],
    write: [...reach.writable, ...(grants.writePaths ?? [])],
    writeDeny: reach.lists.landing,
    writeExceptions: [
      ...reach.workRoots.map(root => ({ under: root, rest: '^/(.*/)?node_modules/' })),
      ...(grants.landingPaths ?? []).map(path => ({ under: path, rest: '^$' })),
    ],
    controlDeny: reach.lists.control,
    network: grants.network || reach.tier === 'workspace' ? 'on' : 'off',
    localPorts: reach.localPorts,
    unixSockets: [...reach.workRoots, reach.sessionTmp],
  };
}

// ════════════════════════════════════════════════════════════
// 凭据
// ════════════════════════════════════════════════════════════

/**
 * 凭据的品牌：只有触及插件构造的凭据带它（不可枚举，展开复制出来的对象不带），存储与沙箱据此把不带它的对象当作没有凭据。
 * 它防的是漏传、误传：第一方包由架构守卫禁止拼凭据，插件是可信代码，进程内蓄意伪造挡不住。登记在全局符号表里，
 * 进程里装了两份本包时也认得
 */
export const REACH_CREDENTIAL: unique symbol = Symbol.for('@aalis/api-reach/credential');

/** require 的结果：拒绝时 message 是回给模型的话（被哪条规则拦下、能不能申请、能申请时的最窄目标） */
export type ReachVerdict = { readonly allowed: true } | { readonly allowed: false; readonly message: string };

/**
 * 触及凭据：按一次工具调用签发，只由触及插件构造；工具从调用上下文取得后转交给存储与沙箱。exec、home 按签发时的触及；
 * require、allows 与 sandboxPolicy 每次按会话当时的设置重算，降档立即生效
 */
export interface ReachCredential {
  readonly [REACH_CREDENTIAL]: true;
  /** 命令在哪执行；none 即这次调用没有本地效果 */
  readonly exec: 'none' | 'sandbox' | 'host';
  /** 场所的主目录：当前目录没有值时取它，不写输出位置的工具写进它；没有本地效果时不带 */
  readonly home?: string;
  /** 判一个模型给的目标，要问时经审批服务问；批准过的记作这次调用的一次性目标 */
  require(request: ReachRequest): Promise<ReachVerdict>;
  /** 存储兜底：同步判一个真实路径能不能读写，含这次调用批准过的一次性目标 */
  allows(effect: 'read' | 'write', realPath: string): boolean;
  /**
   * 这条命令的沙箱策略，带上这次调用批准过的提权：范围外写并进可写的根（其下的落点照样拒写），按落点批准的只放回那一个
   * 确切路径；只在 exec 为 sandbox 时可取
   */
  sandboxPolicy(): SandboxPolicy;
  /**
   * 子进程环境：取自 owner 的 login shell（在场所的主目录下取一次），宿主执行用完整的；沙箱内是同一份，只去掉 AALIS_* 与
   * SSH_AUTH_SOCK，再注入沙箱要的几项。没有本地效果的凭据抛错
   */
  processEnv(mode: 'sandbox' | 'host'): Promise<Record<string, string>>;
}

/** 带品牌符号的对象才是凭据 */
export function isReachCredential(value: unknown): value is ReachCredential {
  return typeof value === 'object' && value !== null && (value as Record<symbol, unknown>)[REACH_CREDENTIAL] === true;
}

// ════════════════════════════════════════════════════════════
// 服务
// ════════════════════════════════════════════════════════════

/** 判目录的结果：能用时是真实路径；不能用时是写给人看的原因（哪一条、带上路径） */
export type DirCheck = { readonly path: string } | { readonly refusal: TextRef };

export interface ReachService {
  /**
   * 按一次工具调用签发凭据：主体取权限服务的 principalOf，场所、附加目录与 worktree 取会话管理里的记录。没有本地效果的调用拿到
   * exec 为 none 的凭据。子会话不挂在会话树上时（沿父会话链往上，有一级父会话不在会话表里、或不认它是自己的子会话）判不出
   * 它的场所，签发的凭据没有本地效果
   */
  forCall(call: OriginTurn): Promise<ReachCredential>;
  /** 会话的主目录：它所属场所的文件夹，子会话随根会话。按此刻的场所现算；文件夹不保证已经建出 */
  homeOf(sessionId: string): string;
  /** 判人给的一个目录能不能当项目工作区，只判不写 */
  checkDir(given: string): Promise<DirCheck>;
  /**
   * 给这个会话加一个附加目录：先照项目工作区的各条判，再判与这个会话的主目录、根会话已有的附加目录或 worktree 重叠；
   * 都过了就把真实路径记到根会话上。同时来的几次各自判完再写，不会记下相同或互相重叠的目录。会话不在会话表里时，
   * 判过之后记不上去，抛错
   */
  addDir(sessionId: string, given: string): Promise<DirCheck>;
  /**
   * 去掉这个会话的一个附加目录：人给的写法（`~` 换成用户主目录）与记下的哪几条是同一个目录就去掉哪几条；没有写法对得上的，
   * 再拿它现在的真实路径找；写法里有 `..` 时不按写法比，只按真实路径找。交回去掉的第一条记下的写法，没有对得上的为
   * undefined。路径比较在 macOS 与 Windows 上不分大小写
   */
  removeDir(sessionId: string, given: string): Promise<string | undefined>;
}

/** 调用型服务：业务层就是提供者的形状 */
export const reach = defineService<ReachService>('reach');
