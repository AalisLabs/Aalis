/**
 * @aalis/api-reach — 触及契约
 *
 * 一次工具调用最多能触及本机的什么：只按会话的档位，不看这一轮是谁（谁能做交给门槛；不挂在会话树上的子会话没有本地效果，
 * 见 ReachService.forCall）。本包只有类型与纯函数：
 * - 档位、每一档的属性（`TIER_TRAITS`）、比两档宽窄的 `tierWithin` 与越界策略；
 * - `resolveReach` 解析出一份触及，`judgeReach` 判一个目标放行、问或拒；
 * - `protectedLists` 生成宿主控制面、持久化与自动执行落点、拒读清单三张清单，`withRealRoots` 按真实路径补上链接出去的根，
 *   工具边界与沙箱用同一份；
 * - `sandboxPolicyOf` 按触及生成沙箱策略；
 * - 触及凭据 `ReachCredential` 的类型与品牌符号：凭据只由触及插件构造，工具经触及服务按这次调用签发后转交；
 * - 触及服务 `reach`：按一次工具调用签发凭据，给出场所的主目录（`homeOf`）；
 * - 判人给的一个目录能不能当项目工作区（`checkDir`，结果 `DirCheck`），给场所增删附加目录（`addDir`、`removeDir`）。
 *
 * 路径一律是真实路径：符号链接已解开；目标不存在时，取最近存在的祖先的真实路径，再接上后面不存在的各段。纯函数收的由调用方
 * 取好再交进来；凭据的 `require`、`allows` 收绝对路径，自己取。`checkDir`、`addDir`、`removeDir` 例外：收的是人给的写法。
 */

import type { Judgment, OriginTurn, Verdict } from '@aalis/api-authority';
import { DATA_DIR_NAME, type HostPaths } from '@aalis/api-host-paths';
import { defineService } from '@aalis/core';
import type { TextRef } from '@aalis/schema-i18n';

// ════════════════════════════════════════════════════════════
// 档位
// ════════════════════════════════════════════════════════════

/**
 * 权限五档，按从低到高列出：关闭、只读、隔离、工作区、全权。先后只是列出的次序：一档比另一档窄不窄看属性
 * （tierWithin），排在前面的不一定更窄
 */
export const ACCESS_TIERS = ['off', 'readonly', 'isolated', 'workspace', 'full'] as const;
export type AccessTier = (typeof ACCESS_TIERS)[number];

/**
 * 一个档位的属性。判定、沙箱策略与凭据只读这些属性，不比较档位名：加一档或改一档只改 TIER_TRAITS。
 * - exec：命令在哪跑；none 即这一档没有本地效果，别的属性都没有；
 * - read：可读的范围：全机，或只有围栏、仓库的 git 目录与本会话临时区；两种都减拒读清单；
 * - write：不问就能写的范围：本会话临时区、围栏（连同仓库的 git 目录与本会话临时区）、全机；
 * - network：命令联网，只有命令在沙箱里跑的档位有。on、off 是设置取「按档位」时的值；never 是这一档不认设置、恒为关
 *   （单条命令仍可申请）；
 * - limited：命令受上限（{@link CommandLimits}），只有命令在沙箱里跑的档位有这一项。
 * 命令在宿主上跑的档位约束不到命令，读与不问就能写的范围只能是全机。命令在沙箱里跑的档位没有不问就能写全机的
 */
export type TierTraits =
  | { readonly exec: 'none' }
  | { readonly exec: 'host'; readonly read: 'all'; readonly write: 'all' }
  | {
      readonly exec: 'sandbox';
      readonly read: 'fence' | 'all';
      readonly write: 'tmp' | 'fence';
      readonly network: 'on' | 'off' | 'never';
      readonly limited: boolean;
    };

// 表没有原型：按一个不是档位名的字符串去取（没经类型检查的调用方给的）取不到东西、解析时抛错，不会取到对象原型上的成员
// 而被当成某一档
export const TIER_TRAITS: Readonly<Record<AccessTier, TierTraits>> = Object.assign(Object.create(null), {
  off: { exec: 'none' },
  readonly: { exec: 'sandbox', read: 'all', write: 'tmp', network: 'off', limited: false },
  isolated: { exec: 'sandbox', read: 'fence', write: 'fence', network: 'never', limited: true },
  workspace: { exec: 'sandbox', read: 'all', write: 'fence', network: 'on', limited: false },
  full: { exec: 'host', read: 'all', write: 'all' },
} satisfies Record<AccessTier, TierTraits>);
// 每份触及带着的属性就是表里的那一项：表与各项都冻结，改一份触及的属性改不到整个进程的这一档
Object.freeze(TIER_TRAITS);
for (const traits of Object.values(TIER_TRAITS)) Object.freeze(traits);

/**
 * 一档各项的宽窄，数越大越宽，依次是：命令在哪跑、可读、不问就能写、联网。没有本地效果的一档什么都不许，各项都最窄；
 * 命令在宿主上跑的档位联网不受限，比命令在沙箱里跑的各档都宽
 */
function widths(traits: TierTraits): readonly number[] {
  if (traits.exec === 'none') return [0, 0, 0, 0];
  return [
    traits.exec === 'host' ? 2 : 1,
    traits.read === 'all' ? 2 : 1,
    ['tmp', 'fence', 'all'].indexOf(traits.write),
    traits.exec === 'host' ? 3 : ['never', 'off', 'on'].indexOf(traits.network),
  ];
}

/**
 * narrow 这一档是不是每一项都不比 wide 宽（同一档算）：是的话，它不问就放行的，wide 在同样的设置下也不问就放行。
 * 排在前面的档位不一定更窄：只读档读得到全机而隔离档读不到
 */
export function tierWithin(narrow: AccessTier, wide: AccessTier): boolean {
  const limits = widths(TIER_TRAITS[wide]);
  return widths(TIER_TRAITS[narrow]).every((width, index) => width <= limits[index]);
}

/**
 * 这一档里声明了要确认的操作还问不问 owner：命令在宿主上跑的档位（全权）不问，其余问。门槛照旧，判定要问的照旧问
 */
export function confirmsIn(tier: AccessTier): boolean {
  return TIER_TRAITS[tier].exec !== 'host';
}

/** 越界策略：要人批的时候出卡问（ask），或一律直接拒绝（deny）。管这个会话的所有卡，不只判定要问的 */
export type BoundaryPolicy = 'ask' | 'deny';

/** 命令联网的设置：按档位、开、关 */
export type CommandNetwork = 'tier' | 'on' | 'off';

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
 * 正则只用锚点、字符类、分组与选择、量词，`rest` 以 ^ 开头，沙箱的生成器才翻译得了。macOS 与 Windows 上不分大小写，Windows 上
 * 反斜杠按斜杠比较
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

/** 触及用到的数据目录布局：宿主给的，加上存储定的几处位置 */
export type ReachPaths = HostPaths & {
  readonly state: string;
  readonly cache: string;
  readonly tmp: string;
  /** 默认工作区 */
  readonly workspace: string;
  /** 聊天窗口的文件夹各在它下面 */
  readonly places: string;
  /** 存下来就会自己生效的内容（人设、技能、她写的插件等） */
  readonly self: string;
  /** 会话收发与产生的附件 */
  readonly attachments: string;
};

export interface ProtectedListsInput {
  readonly paths: ReachPaths;
  /** 操作系统用户的主目录 */
  readonly userHome: string;
  readonly platform: NodeJS.Platform;
  /** 安装集的形态：源码形态下有 packages/；npm 形态是 create-aalis 生成的项目 */
  readonly form: 'source' | 'npm';
  /** 安装集以外、守护进程加载了代码或会去找代码的目录，如经链接装进来的插件、按 Node 的规则往上找包的各级 node_modules */
  readonly codeDirs: readonly string[];
  /** 守护进程的入口文件（启动脚本的真实路径），取不到时不给；只在 npm 形态下归宿主控制面 */
  readonly entry?: string;
}

export interface ProtectedLists {
  readonly platform: NodeJS.Platform;
  /** 宿主控制面（改 Aalis 自己）：命令在沙箱里跑的档位写它要问，沙箱里写不了 */
  readonly control: readonly PathRule[];
  /**
   * 持久化与自动执行落点：命令在沙箱里跑的档位写它要问，沙箱里写不了。装着落点的目录本身也算，免得在别处摆好整棵子树再
   * 改名到位。伪装裸仓库要的 HEAD 与不叫 .git 的 git 目录由触及按它的 git 目录补上
   */
  readonly landing: readonly PathRule[];
  /**
   * 拒读清单：命令在沙箱里跑的档位读写它都要问，沙箱里读不到；在宿主上执行的命令（命令在宿主上跑的档位，以及批准过的
   * 宿主执行）约束不到
   */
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
      // （dotfiles 仓库），布局里的目录也可能链接到别的磁盘：另以它们为根各列一条，才能按真实路径补上（withRealRoots）
      { path: paths.data, except: [paths.workspace, paths.places, paths.tmp, paths.self].map(path => ({ path })) },
      ...[paths.config, paths.secrets, paths.state, paths.logs, paths.cache, paths.run, paths.attachments].map(
        path => ({
          path,
        }),
      ),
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
      // self：存下来就会自己生效的内容（人设、技能，以及宿主当代码装载的 self/plugins 里她写的插件），整个目录都算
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
      // 放回。secrets.yaml 与布局里拒读的目录另各列一条，理由同宿主控制面
      {
        path: paths.data,
        except: [paths.workspace, paths.places, paths.self, paths.logs, paths.config].map(path => ({ path })),
      },
      ...[paths.secrets, paths.state, paths.cache, paths.run, paths.tmp, paths.attachments].map(path => ({ path })),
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

export interface ReachInput {
  /** 这个会话生效的档位、越界策略与命令联网的设置 */
  readonly tier: AccessTier;
  readonly onBoundary: BoundaryPolicy;
  readonly commandNetwork: CommandNetwork;
  /** 场所的主目录，即场所的文件夹：窗口是它在场所目录下的文件夹，默认工作区是默认工作区目录，项目工作区是登记的目录 */
  readonly place: { readonly home: string };
  /** 会话所在场所的附加可写目录 */
  readonly extraRoots: readonly string[];
  /** 本会话树建的 worktree */
  readonly worktrees: readonly string[];
  /** 主目录、附加目录与 worktree 所在仓库的 git 目录（common dir）：写限在围栏内的档位可写，落点除外 */
  readonly gitDirs: readonly string[];
  /** 本会话临时区 */
  readonly sessionTmp: string;
  /** 沙箱里拒连的本机端口 */
  readonly localPorts: readonly number[];
  /** 插件登记的只读根：读限在围栏内的档位可读，不可写 */
  readonly sharedReadRoots: readonly string[];
  /** 命令的上限：属性 limited 的档位用它 */
  readonly limits: CommandLimits;
  readonly lists: ProtectedLists;
}

/**
 * 命令的上限，管命令在哪跑都一样（申请了在本机执行的也管）：起命令的照它限（api-sandbox 的 prepareCommand），执行命令的判定先量
 * folders。CPU 与单个文件经 setrlimit，Windows 上不限；内存与进程数 macOS 上限不住，不在这里
 */
export interface CommandLimits {
  /** 一条命令从起到停最多多少秒，转到后台的接着算 */
  readonly seconds: number;
  /** 每个进程最多用多少秒 CPU */
  readonly cpuSeconds: number;
  /** folders 合计最多多少字节，单个文件也不超过它 */
  readonly bytes: number;
  /** 量大小的目录：宿主给这个会话建的可写处（聊天窗口的文件夹、本会话临时区）；owner 加的附加目录与 worktree 不量 */
  readonly folders: readonly string[];
}

/** 有本地效果的档位的属性 */
type LocalTraits = Exclude<TierTraits, { readonly exec: 'none' }>;

/** 有本地效果的触及里，命令在哪执行与这一档的属性之外的各项 */
interface LocalReachBase {
  readonly onBoundary: BoundaryPolicy;
  /** 场所的主目录 */
  readonly home: string;
  readonly sessionTmp: string;
  /** 围栏：场所的主目录、附加可写目录、本会话树建的 worktree。写不限在围栏内的档位为空 */
  readonly workRoots: readonly string[];
  /**
   * 不问就能写的根：写限在围栏内的档位是围栏、仓库的 git 目录与本会话临时区；只能写临时区的档位只有本会话临时区；
   * 其余为空
   */
  readonly writable: readonly string[];
  /** 读限在围栏内的档位可读的根（围栏、仓库的 git 目录、本会话临时区、插件登记的只读根）；其余档位没有这一项 */
  readonly readRoots?: readonly string[];
  /** 不另申请时命令联不联网：属性里的 network 是 on、off 时按设置（设置取「按档位」时照属性），是 never 或没有时为假 */
  readonly commandNetwork: boolean;
  readonly localPorts: readonly number[];
  /** 命令的上限：属性 limited 的档位才有 */
  readonly limits?: CommandLimits;
  /** 这份触及的三张清单：落点按仓库的 git 目录补上（见 resolveReach） */
  readonly lists: ProtectedLists;
}

/**
 * 有本地效果的触及：档位有本地效果的会话才有。exec 是命令在哪执行，traits 是这一档的属性：exec 就是属性里的那一项，对不上的
 * 写不出来。判定与沙箱策略的分支只看属性，各根的列表与联网那一项是 resolveReach 解析好的数据
 */
export type LocalReach = {
  [E in LocalTraits['exec']]: LocalReachBase & {
    readonly exec: E;
    readonly traits: Extract<LocalTraits, { readonly exec: E }>;
  };
}[LocalTraits['exec']];

/** 一份触及：没有本地效果时读写执行联网一律拒 */
export type Reach = { readonly exec: 'none' } | LocalReach;

/** 没有本地效果的触及 */
export const NO_LOCAL_EFFECT: Reach = Object.freeze({ exec: 'none' });

/**
 * 解析触及：档位有本地效果的有本地效果。落点按这份触及的 git 目录补上：git 目录不一定叫 .git（裸仓库、分开放的 git 目录），它本身
 * 与它里面的落点照样拦；伪装裸仓库要的 HEAD 是落点，.git 与这些 git 目录里的除外
 */
export function resolveReach(input: ReachInput): Reach {
  const traits = TIER_TRAITS[input.tier];
  if (traits.exec === 'none') return NO_LOCAL_EFFECT;
  const network = traits.exec === 'sandbox' ? traits.network : undefined;
  const { home } = input.place;
  const fence = [...new Set([home, ...input.extraRoots, ...input.worktrees])];
  const fenced = [...new Set([...fence, ...input.gitDirs, input.sessionTmp])];
  const workRoots = traits.write === 'fence' ? fence : [];
  const writable = traits.write === 'fence' ? fenced : traits.write === 'tmp' ? [input.sessionTmp] : [];
  const landing = [
    ...input.lists.landing,
    { pattern: '/HEAD$', except: [{ pattern: '/\\.git/' }, ...input.gitDirs.map(path => ({ path }))] },
    ...input.gitDirs.map(dir => ({ under: dir, rest: `^($|/${GIT_DIR_LANDING})` })),
  ];
  const local: LocalReachBase = {
    onBoundary: input.onBoundary,
    home,
    sessionTmp: input.sessionTmp,
    workRoots,
    writable,
    ...(traits.read === 'fence' && { readRoots: [...new Set([...fenced, ...input.sharedReadRoots])] }),
    commandNetwork:
      (network === 'on' || network === 'off') &&
      (input.commandNetwork === 'tier' ? network : input.commandNetwork) === 'on',
    localPorts: input.localPorts,
    ...(traits.exec === 'sandbox' && traits.limited && { limits: input.limits }),
    lists: { ...input.lists, landing },
  };
  return traits.exec === 'sandbox' ? { ...local, exec: 'sandbox', traits } : { ...local, exec: 'host', traits };
}

/**
 * 要判的一个目标：读写的真实路径（whole 为整个换掉这个路径：改名、删除、移走的两端，只对写有意义）；写一份编排定义（按 id，
 * 不是路径）；读本进程的环境变量；执行一条命令（host 为要在沙箱外执行）；要联网的命令
 */
export type ReachRequest =
  | { readonly effect: 'read' | 'write'; readonly path: string; readonly whole?: true }
  | { readonly effect: 'write'; readonly workflow: string }
  | { readonly effect: 'read'; readonly env: true }
  | { readonly effect: 'exec'; readonly host: boolean }
  | { readonly effect: 'network' };

/**
 * 要问的原因：越界（范围外读、范围外写、宿主执行、命令默认不联网时联网），与三样保护（写宿主控制面、读写拒读清单、
 * 写落点）
 */
export type ReachAskReason =
  | { readonly kind: 'boundary'; readonly target: 'read-path' | 'write-path' | 'host-exec' | 'network' }
  | { readonly kind: 'control-plane' | 'deny-read' | 'landing' };

/**
 * 判定：放行；问；拒——没有本地效果，按编号够到文件的写法（判不出是哪个路径，不可申请），或越界策略为拒（带着本来要问的原因）
 */
export type ReachDecision =
  | { readonly verdict: 'allow' }
  | { readonly verdict: 'ask'; readonly reason: ReachAskReason }
  | { readonly verdict: 'deny'; readonly rule: 'no-local-effect' | 'by-id-path' }
  | { readonly verdict: 'deny'; readonly rule: 'boundary-policy'; readonly reason: ReachAskReason };

const ALLOW: ReachDecision = { verdict: 'allow' };
const WRITE_PATH: ReachAskReason = { kind: 'boundary', target: 'write-path' };

/** macOS 上按卷与文件编号够到文件的两种写法：取不到真实路径，判不出是哪个路径 */
const BY_ID_ROOTS = ['/.vol', '/.resolve'];

/**
 * 判一个目标放行、问或拒。没有本地效果的一律拒；命令在宿主上跑的档位（全权）一律放行，三样保护也不拦；其余按属性：
 * - macOS 上按编号够到文件的写法（BY_ID_ROOTS 下的路径）读写一律拒；
 * - 三样保护不论在不在围栏内都要问：写宿主控制面，读拒读清单（本会话临时区除外），写拒读清单里的路径与读同样（排在落点与
 *   可写的根之前），写落点；读环境变量与读拒读清单里的同样问（里面有密钥）；
 * - 整个换掉一个路径（whole）时，它是宿主控制面某条以具体目录或文件为根的规则的根本身或上级的，按宿主控制面问：换掉上级就
 *   换掉了里面受保护的那一条，不用写它本身。
 */
export function judgeReach(reach: Reach, request: ReachRequest): ReachDecision {
  if (reach.exec === 'none') return { verdict: 'deny', rule: 'no-local-effect' };
  if (reach.exec === 'host') return ALLOW;
  const { traits, lists } = reach;
  // 越界策略为拒时要问的直接拒
  const ask = (reason: ReachAskReason): ReachDecision =>
    reach.onBoundary === 'deny' ? { verdict: 'deny', rule: 'boundary-policy', reason } : { verdict: 'ask', reason };
  const within = (root: string, path: string) => matchesRule({ path: root }, path, lists.platform);
  const listed = (rules: readonly PathRule[], path: string) =>
    rules.some(rule => matchesRule(rule, path, lists.platform));
  const denyRead = (path: string) => !within(reach.sessionTmp, path) && listed(lists.denyRead, path);
  if ('path' in request && lists.platform === 'darwin' && BY_ID_ROOTS.some(root => within(root, request.path)))
    return { verdict: 'deny', rule: 'by-id-path' };
  switch (request.effect) {
    case 'read': {
      if ('env' in request) return ask({ kind: 'deny-read' });
      const { path } = request;
      if (within(reach.sessionTmp, path)) return ALLOW;
      if (denyRead(path)) return ask({ kind: 'deny-read' });
      return traits.read === 'fence' && !reach.readRoots?.some(root => within(root, path))
        ? ask({ kind: 'boundary', target: 'read-path' })
        : ALLOW;
    }
    case 'exec':
      return request.host ? ask({ kind: 'boundary', target: 'host-exec' }) : ALLOW;
    case 'network':
      return reach.commandNetwork ? ALLOW : ask({ kind: 'boundary', target: 'network' });
    case 'write':
      if ('path' in request) {
        const { path } = request;
        if (
          listed(lists.control, path) ||
          (request.whole && lists.control.some(rule => 'path' in rule && within(path, rule.path)))
        )
          return ask({ kind: 'control-plane' });
        if (denyRead(path)) return ask({ kind: 'deny-read' });
        if (listed(lists.landing, path)) return ask({ kind: 'landing' });
        return reach.writable.some(root => within(root, path)) ? ALLOW : ask(WRITE_PATH);
      }
      // 编排定义不在围栏里：读得到全机、不问就能写围栏的档位放行，其余当范围外写
      return traits.read === 'all' && traits.write === 'fence' ? ALLOW : ask(WRITE_PATH);
  }
}

// ════════════════════════════════════════════════════════════
// 沙箱策略
// ════════════════════════════════════════════════════════════

/**
 * 沙箱策略：只由触及生成，工具不自己拼。各段的先后（后面的压过前面的），生成器照这个顺序翻译：
 * - 读：默认可读（有 readWithin 时默认拒，只放它列的根与命令运行少不了的系统目录、工具链目录）→ readDeny 拒 →
 *   readAllow 放回；
 * - 写：默认拒 → write 放 → writeDeny 拒 → writeExceptions 放回 → controlDeny 拒 → writeAllow 放回。
 */
export interface SandboxPolicy {
  /**
   * 有这一项时读默认拒，只放它列的根（读限在围栏内的档位）；命令运行少不了的系统目录与工具链目录由生成器另放，不在这里列。
   * 没有时默认可读
   */
  readonly readWithin?: readonly string[];
  /** 拒读清单（规则自带例外） */
  readonly readDeny: readonly PathRule[];
  /** 拒读之后放回：本会话临时区，与这条命令批过的拒读清单里的确切路径 */
  readonly readAllow: readonly PathRule[];
  /** 可写的根，含这条命令批过的范围外写 */
  readonly write: readonly string[];
  /** 落点与拒读清单拒写（本会话临时区不算在拒读清单里） */
  readonly writeDeny: readonly PathRule[];
  /** 拒写之后放回：锚定在可写范围各根下的项目内 node_modules */
  readonly writeExceptions: readonly PathRule[];
  /** 宿主控制面拒写，排在上面各段之后 */
  readonly controlDeny: readonly PathRule[];
  /** 最后放回：这条命令批过的落点、拒读清单与宿主控制面里的写，只放那一个确切路径 */
  readonly writeAllow: readonly PathRule[];
  /** on：IP 出网，减去 localPorts */
  readonly network: 'off' | 'on';
  /** 拒连的本机端口 */
  readonly localPorts: readonly number[];
  /** 可连的 unix socket 所在的目录：可写范围与本会话临时区，其余一律拒连，与 network 无关 */
  readonly unixSockets: readonly string[];
}

/**
 * 按触及生成这条命令的沙箱策略；命令不在沙箱里执行的触及（没有本地效果，或命令在宿主上跑的档位）没有沙箱策略。approved 是这条
 * 命令批过的目标，此刻仍要问的才放（与凭据认批过的一次性目标同一条：不越过此刻的拒），按要问的原因放：范围外读、范围外写的路径
 * 并进可读、可写的根（其下要按别的原因问的照样拒）；拒读清单里的读，与落点、拒读清单、宿主控制面里的写只放那一个确切路径；
 * 联网开网。确切路径的写放在宿主控制面拒写之后：判定先认宿主控制面，按落点或拒读清单批过的路径不在宿主控制面里，放在哪一段
 * 结果相同
 */
export function sandboxPolicyOf(reach: Reach, approved: readonly ReachRequest[] = []): SandboxPolicy {
  if (reach.exec !== 'sandbox') throw new Error(`这次调用的命令不在沙箱里执行（${reach.exec}），没有沙箱策略`);
  const granted = approved.flatMap(request => {
    const decision = judgeReach(reach, request);
    return decision.verdict === 'ask' ? [{ request, reason: decision.reason }] : [];
  });
  const paths = (effect: 'read' | 'write', root: boolean) =>
    granted.flatMap(({ request, reason }) =>
      'path' in request && request.effect === effect && (reason.kind === 'boundary') === root ? [request.path] : [],
    );
  const exact = (effect: 'read' | 'write') => paths(effect, false).map(path => ({ under: path, rest: '^$' }));
  return {
    ...(reach.traits.read === 'fence' && { readWithin: [...(reach.readRoots ?? []), ...paths('read', true)] }),
    readDeny: reach.lists.denyRead,
    readAllow: [{ path: reach.sessionTmp }, ...exact('read')],
    write: [...reach.writable, ...paths('write', true)],
    writeDeny: [
      ...reach.lists.landing,
      ...reach.lists.denyRead.map(rule => ({ ...rule, except: [...(rule.except ?? []), { path: reach.sessionTmp }] })),
    ],
    writeExceptions: reach.workRoots.map(root => ({ under: root, rest: '^/(.*/)?node_modules/' })),
    controlDeny: reach.lists.control,
    writeAllow: exact('write'),
    network: reach.commandNetwork || granted.some(({ request }) => request.effect === 'network') ? 'on' : 'off',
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
 * 触及凭据：按一次工具调用签发，只由触及插件构造；工具经触及服务签发后转交给存储与沙箱。home 按签发时的触及；
 * exec、require、allows、sandboxPolicy 与 processEnv 每次按会话当时的设置重算，改档立即生效。签发时没有本地效果的凭据
 * 在这次调用里一直没有：主目录与本会话临时区是签发时备的
 */
export interface ReachCredential {
  readonly [REACH_CREDENTIAL]: true;
  /** 命令此刻在哪执行；none 即没有本地效果 */
  readonly exec: 'none' | 'sandbox' | 'host';
  /** 场所的主目录；签发时没有本地效果的不带 */
  readonly home?: string;
  /** 本会话临时区；签发时没有本地效果的不带 */
  readonly sessionTmp?: string;
  /**
   * 当前目录：签发时会话记着的当前目录（会话字段 currentDir），没有时是 home。模型给的相对路径接在它后面，不写输出位置的工具
   * 写进它；签发时没有本地效果的不带
   */
  readonly cwd?: string;
  /** 命令此刻的上限（见 {@link CommandLimits}）；此刻的档位没有上限的没有 */
  readonly limits?: CommandLimits;
  /** 模型给的路径取规整后的绝对路径：相对的接在 cwd 后，没给的（含空串）就是 cwd；签发时没有本地效果的接在根上 */
  at(input: string | undefined): string;
  /**
   * 一起判这次调用要碰的全部目标，路径先取规整后的真实路径（不存在的按它之后会落在的地方取）。有拒的回第一个拒的话。给了
   * approve（工具传调用上下文的 approveFor）的，各项换成判定一起交给它，都是放行：inRange 为在围栏内（档位读写都限在围栏内，
   * 读的在可读的根里、写的在不问就能写的根里；命令在这种沙箱里跑、不出沙箱；联网与编排定义不算），要问的带 ask（这一项与原因）；
   * 它准了就放行，要问的路径记作这次调用批过的一次性目标，它不准回它的原因。没给的，有要问的回要 owner 批准、这里没有可用的审批
   */
  require(
    requests: readonly ReachRequest[],
    approve?: (judgments: readonly Judgment[]) => Promise<Verdict>,
  ): Promise<ReachVerdict>;
  /**
   * 存储兜底：判一个绝对路径此刻能不能读写，路径同样先规整；whole 同 {@link ReachRequest}（整个换掉这个路径：改名、删除、
   * 移走的两端）。认这次调用批过的一次性目标：批的那一个路径；批过读的，它下面只是范围外读的也认（落进拒读清单等要按别的原因
   * 问的不认）
   */
  allows(effect: 'read' | 'write', path: string, whole?: true): Promise<boolean>;
  /** 这条命令的沙箱策略，带上这次调用批过的目标（见 {@link sandboxPolicyOf}）；只在 exec 为 sandbox 时可取 */
  sandboxPolicy(): SandboxPolicy;
  /**
   * 子进程环境：取自 owner 的 login shell（在场所的主目录下取一次），宿主执行用完整的；沙箱内是同一份，只去掉本实例的变量
   * （api-host-paths 的 envPrefix 开头的）与 SSH_AUTH_SOCK，再注入沙箱要的几项。此刻没有本地效果的抛错。要哪一种环境由调用方给，不核对它与此刻命令在哪跑
   * 对不对得上（批准过的宿主执行要用完整的）：等的期间会话的设置可能变了，执行之前按此刻的 exec 与 require 再判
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

/**
 * 场所：种类与场所键，与会话管理的场所同形（按结构写在这里，本包不依赖会话管理）。不收裸的场所键：房间的会话 id 本身拆得成
 * 窗口键，把会话 id 当场所键传进来会悄悄算出别的文件夹
 */
interface Place {
  readonly kind: 'window' | 'workspace';
  readonly key: string;
}

export interface ReachService {
  /**
   * 按一次工具调用签发凭据：档位等三项设置按这次调用的会话与入口平台读，场所、附加目录与 worktree 取会话管理里的记录，不看
   * 这一轮是谁。没有本地效果的调用拿到 exec 为 none 的凭据。子会话不挂在会话树上时（沿父会话链往上，有一级父会话不在会话表里、
   * 或不认它是自己的子会话）判不出它的场所，签发的凭据没有本地效果。入口平台缺省时按 'unknown' 读，与执行器交给守卫的写法
   * 相同：工具把调用上下文原样交来，读到的档位与守卫读的一致
   */
  forCall(call: Omit<OriginTurn, 'platform'> & { readonly platform?: string }): Promise<ReachCredential>;
  /**
   * 收客户端报的环境快照（在本机开的客户端订阅会话时报它所在 shell 的环境）：按根会话存在内存，新的替换旧的，根会话删除时清掉，
   * 不落盘；找不到根会话的不存。之后这棵会话树里的子进程以它为基础环境，代替 owner 的 login shell 环境，按谁的一轮与档位留哪些
   * 的规则不变（见 {@link ReachCredential.processEnv}）。调用方只交 owner 自己的客户端报的
   */
  reportEnv(sessionId: string, env: Readonly<Record<string, string>>): void;
  /**
   * 这个会话此刻生效的档位与越界策略，按会话与入口平台读：执行守卫据它判确认问不问（{@link confirmsIn}）、要人批的出不出卡，
   * 并在卡没结时比较它有没有变
   */
  boundaryOf(sessionId: string, platform: string): { tier: AccessTier; onBoundary: BoundaryPolicy };
  /**
   * 场所的主目录：窗口是按窗口键的三段算出的文件夹，默认工作区是默认工作区目录，项目工作区是登记的目录。按此刻登记的工作区
   * 现算；窗口键拆不成三段、工作区对不上任何登记着的工作区时抛错。文件夹不保证已经建出
   */
  homeOf(place: Place): string;
  /** 判人给的一个目录能不能当项目工作区，只判不写 */
  checkDir(given: string): Promise<DirCheck>;
  /**
   * 给场所加一个附加目录：先照项目工作区的各条判，再判与场所的主目录、已有的附加目录或场所里各根会话的 worktree 重叠；
   * 都过了就把真实路径记到场所上（场所里的会话共用）。同时来的几次各自判完再写，不会记下相同或互相重叠的目录。给不出主目录
   * 或记不上（工作区没有登记）时，判过之后抛错
   */
  addDir(place: Place, given: string): Promise<DirCheck>;
  /**
   * 去掉场所的一个附加目录：人给的写法（`~` 换成用户主目录）与记下的哪几条是同一个目录就去掉哪几条；没有写法对得上的，
   * 再拿它现在的真实路径找；写法里有 `..` 时不按写法比，只按真实路径找。交回去掉的第一条记下的写法，没有对得上的为
   * undefined。路径比较在 macOS 与 Windows 上不分大小写
   */
  removeDir(place: Place, given: string): Promise<string | undefined>;
  /**
   * 登记一个本机端口，命令在沙箱里时拒连它：Aalis 的插件登记自己开的、连的本机服务（数据库、页面、模型服务等）的端口，
   * 会话里的命令不该直接连这些服务。同一个端口登记几次就要撤回几次才放开。返回撤回
   */
  guardLocalPort(port: number): () => void;
  /**
   * 登记一个给命令只读的根：读限在围栏内的档位里判定与沙箱都可读、不可写，用于插件交给命令用的文件（如技能自带的脚本）。
   * 给绝对路径，按它的真实路径算；同一个根登记几次就要撤回几次才去掉。返回撤回
   */
  shareReadRoot(path: string): () => void;
}

/** 各协议的缺省端口：网址里没写端口时用 */
const DEFAULT_PORTS: Readonly<Record<string, number>> = { 'http:': 80, 'https:': 443, 'ws:': 80, 'wss:': 443 };

/**
 * 插件连的地址是本机回环时交回它的端口，给 {@link ReachService.guardLocalPort} 登记：主机是 localhost、以 .localhost 结尾、
 * 127.0.0.0/8、::1 与映射成 IPv6 的 127.x，或 0.0.0.0 与 ::（连它们就是连本机）。只看字面，不解析域名。网址里没写端口时
 * 取 fallback，没给再取 http、https、ws、wss 的缺省端口；解析不了、不是回环或定不出端口的没有
 */
export function loopbackPort(url: string, fallback?: number): number | undefined {
  if (!URL.canParse(url)) return undefined;
  const { hostname, port, protocol } = new URL(url);
  const host = hostname.replace(/^\[(.*)\]$/, '$1').toLowerCase();
  const loopback =
    host === 'localhost' ||
    host.endsWith('.localhost') ||
    /^127\.\d+\.\d+\.\d+$/.test(host) ||
    /^::ffff:7f[0-9a-f]{2}:[0-9a-f]{1,4}$/.test(host) ||
    ['::1', '0.0.0.0', '::'].includes(host);
  if (!loopback) return undefined;
  return port === '' ? (fallback ?? DEFAULT_PORTS[protocol]) : Number(port);
}

/**
 * 触及的业务层：两种登记在这里校验，归属这次激活，提供者换人自动重挂，随激活撤回；同一次激活重复登记同一个端口或根只算
 * 一次
 */
export const reach = defineService<ReachService, ReachService>('reach', port => {
  const ports = port.registrar<number>({ key: String, register: (service, local) => service.guardLocalPort(local) });
  const roots = port.registrar<string>({ key: path => path, register: (service, path) => service.shareReadRoot(path) });
  return Object.assign(Object.create(port.provider) as ReachService, {
    guardLocalPort(local: number) {
      if (!Number.isInteger(local) || local < 1 || local > 65535)
        throw new Error(`本机端口要是 1 到 65535 的整数：${local}`);
      return ports.add(local);
    },
    shareReadRoot(path: string) {
      // 绝对路径：POSIX 的 /，Windows 的盘符或 UNC
      if (!/^(\/|[A-Za-z]:[\\/]|\\\\)/.test(path)) throw new Error(`只读根要给绝对路径：${path}`);
      return roots.add(path);
    },
  });
});
