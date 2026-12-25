/**
 * @aalis/api-reach — 触及契约
 *
 * 一次工具调用最多能触及本机的什么：只按会话的档位，不看这一轮是谁（谁能做交给门槛；找不到根会话的子会话没有本地效果，
 * 见 ReachService.forCall）。本包只有类型与纯函数：
 * - 档位、每一档的属性（`TIER_TRAITS`）与会话的审批设置（`SessionBoundary`）；
 * - `resolveReach` 解析出一份触及，`judgeReach` 判一个目标放行、问或拒；
 * - 两张受保护的清单：读写都要批的、只有写要批的。条目由触及服务的提供者给，`withRealRoots` 按真实路径补上链接出去的根，
 *   工具边界与沙箱用同一份；
 * - `sandboxPolicyOf` 按触及生成沙箱策略，`commandOnline` 判沙箱里的命令该不该联网（联网只连得上公网代理 `CommandProxy`）；
 * - 触及凭据 `ReachCredential` 的类型与品牌符号：凭据只由触及插件构造，工具经触及服务按这次调用签发后转交；
 * - 触及服务 `reach`：按一次工具调用签发凭据，给出场所的主目录（`homeOf`）；
 * - 判人给的一个目录能不能当项目工作区（`checkDir`，结果 `DirCheck`），给场所增删附加目录（`addDir`、`removeDir`）。
 *
 * 路径一律是真实路径：符号链接已解开；目标不存在时，取最近存在的祖先的真实路径，再接上后面不存在的各段。纯函数收的由调用方
 * 取好再交进来；凭据的 `require`、`permitted` 收绝对路径，自己取。`checkDir`、`addDir`、`removeDir` 例外：收的是人给的写法。
 */

import type { Judgment, OriginTurn, Verdict } from '@aalis/api-authority';
import { defineService } from '@aalis/core';
import type { TextRef } from '@aalis/schema-i18n';

// ════════════════════════════════════════════════════════════
// 档位
// ════════════════════════════════════════════════════════════

/**
 * 权限五档，按从低到高列出：关闭、只读、隔离、工作区、全机。先后只是列出的次序，一档怎样看它的属性（TIER_TRAITS），
 * 排在前面的不一定更窄：只读档读得到全机而隔离档读不到
 */
export const ACCESS_TIERS = ['off', 'readonly', 'isolated', 'workspace', 'full'] as const;
export type AccessTier = (typeof ACCESS_TIERS)[number];

/**
 * 一个档位的属性。判定、沙箱策略与凭据只读这些属性，不比较档位名：加一档或改一档只改 TIER_TRAITS。
 * - exec：命令在哪跑；none 即这一档没有本地效果，别的属性都没有；
 * - read：可读的范围：全机，或只有围栏、仓库的 git 目录与本会话临时区；两种都减读写都要批的；
 * - write：不问就能写的范围：本会话临时区、围栏（连同仓库的 git 目录与本会话临时区）、全机；
 * - network：联网，只有命令在沙箱里跑的档位有，是设置取「按档位」时的值；
 * - limited：命令受上限（{@link CommandLimits}），只有命令在沙箱里跑的档位有这一项。
 * 命令在宿主上跑的档位约束不到命令，读与不问就能写的范围只能是全机。命令在沙箱里跑的档位没有不问就能写全机的
 */
export type TierTraits =
  | { readonly exec: 'none' }
  | { readonly exec: 'host'; readonly read: 'all'; readonly write: 'all' }
  | ({
      readonly exec: 'sandbox';
      readonly write: 'tmp' | 'fence';
      readonly network: 'on' | 'off';
      readonly limited: boolean;
    } & ({ readonly read: 'fence' } | { readonly read: 'all' }));

// 表没有原型：按一个不是档位名的字符串去取（没经类型检查的调用方给的）取不到东西、解析时抛错，不会取到对象原型上的成员
// 而被当成某一档
export const TIER_TRAITS: Readonly<Record<AccessTier, TierTraits>> = Object.assign(Object.create(null), {
  off: { exec: 'none' },
  readonly: { exec: 'sandbox', read: 'all', write: 'tmp', network: 'off', limited: false },
  isolated: { exec: 'sandbox', read: 'fence', write: 'fence', network: 'off', limited: true },
  workspace: { exec: 'sandbox', read: 'all', write: 'fence', network: 'on', limited: false },
  full: { exec: 'host', read: 'all', write: 'all' },
} satisfies Record<AccessTier, TierTraits>);
// 每份触及带着的属性就是表里的那一项：表与各项都冻结，改一份触及的属性改不到整个进程的这一档
Object.freeze(TIER_TRAITS);
for (const traits of Object.values(TIER_TRAITS)) Object.freeze(traits);

/** 要人批时：出卡问（ask），或一律直接拒绝（deny）。管这个会话的所有卡，不只判定要问的 */
export type BoundaryPolicy = 'ask' | 'deny';

/**
 * 会话此刻的档位与两项审批设置：要人批时问还是直接拒绝；免确认（noConfirm）时够门槛的不问直接做、不够门槛的直接拒，不出卡，
 * 要人批时是直接拒绝的以直接拒绝为准
 */
export interface SessionBoundary {
  tier: AccessTier;
  onBoundary: BoundaryPolicy;
  noConfirm: boolean;
}

/** 联网的设置：按档位、开、关 */
export type NetworkSetting = 'tier' | 'on' | 'off';

// ════════════════════════════════════════════════════════════
// 路径规则与两张清单
// ════════════════════════════════════════════════════════════

/**
 * 路径匹配，三种：
 * - `path`：这个路径与它下面的全部；
 * - `pattern`：对整条路径的正则（源码）；
 * - `under` 加 `rest`：只看 under 这个目录与它下面的，`rest` 是对去掉 under 之后余下那一截的正则（就是它时是空串，否则
 *   以斜杠开头）。要锚在某个目录上的正则用这一种给，不把路径拼进 `pattern`：目录才能按真实路径补（withRealRoots）。
 *
 * 判定按 JS 正则比，点号也中换行；macOS 与 Windows 上不分大小写（路径按 {@link foldPath} 折叠后比），Windows 上反斜杠按斜杠比较。沙箱的生成器把同一条原样交给系统，
 * 只用两边意思相同的写法（`\d` 这类、`{n}` 计数、`(?` 开头的分组、中间的 `^` 在 macOS 的沙箱里意思不同），`rest` 以 ^ 开头，最外层
 * 有选择的括起来
 */
export type PathMatcher =
  | { readonly path: string }
  | { readonly pattern: string }
  | { readonly under: string; readonly rest: string };

/**
 * 清单里的一条：命中 matcher 且不在 except 里。byName：这一条是按名字匹配写的（正则，不指具体位置），只管匹配上的路径；没有这一
 * 项的是写成具体位置的，装着它的各级目录也不能整个换掉（{@link holds}）
 */
export type PathRule = PathMatcher & { readonly except?: readonly PathMatcher[]; readonly byName?: true };

/** 主机的操作系统，取值同 Node 的 `process.platform` */
export type HostPlatform =
  | 'aix'
  | 'android'
  | 'cygwin'
  | 'darwin'
  | 'freebsd'
  | 'haiku'
  | 'linux'
  | 'netbsd'
  | 'openbsd'
  | 'sunos'
  | 'win32';

/** 路径落在这条规则里：命中它、且不在它的例外里 */
export function matchesRule(rule: PathRule, path: string, platform: HostPlatform): boolean {
  return hit(rule, path, platform) && !excepted(rule, path, platform);
}

const excepted = (rule: PathRule, path: string, platform: HostPlatform) =>
  rule.except?.some(matcher => hit(matcher, path, platform)) ?? false;

function hit(matcher: PathMatcher, path: string, platform: HostPlatform): boolean {
  const key = keyOf(path, platform);
  // 点号也中换行：沙箱里的点号中任一个字节，名字里带换行的路径两边才对得上
  const matches = (source: string, text: string) => new RegExp(source, foldsCase(platform) ? 'si' : 's').test(text);
  if ('pattern' in matcher) return matches(matcher.pattern, key);
  if ('path' in matcher) return below(keyOf(matcher.path, platform), key) !== undefined;
  const rest = below(keyOf(matcher.under, platform), key);
  return rest !== undefined && matches(matcher.rest, rest);
}

/** key 是 root 或在它下面时，去掉 root 之后余下的那一截（空串，或以斜杠开头）；不在它下面时为 undefined。root 可以带结尾的斜杠 */
function below(root: string, key: string): string | undefined {
  const dir = root.replace(/\/$/, '');
  return key === dir || key.startsWith(`${dir}/`) ? key.slice(dir.length) : undefined;
}

/** 这个平台上比路径不分大小写，先按 {@link foldPath} 折叠再比（macOS 与 Windows 的卷默认不分） */
export function foldsCase(platform: HostPlatform): boolean {
  return platform === 'darwin' || platform === 'win32';
}

const escapeRegex = (text: string) => text.replace(/[.*+?^${}()|[\]\\]/g, '\\$&');

/** 规则去掉例外后的正则（源码），锚在目录上的把目录拼进去；目录先经 written 换写法，缺省照原样 */
export function sourceOf(matcher: PathMatcher, written = (dir: string) => dir): string {
  if ('pattern' in matcher) return matcher.pattern;
  const root = escapeRegex(written('path' in matcher ? matcher.path : matcher.under).replace(/\/$/, ''));
  return `^${root}${'path' in matcher ? '(/|$)' : matcher.rest.slice(1)}`;
}

/**
 * 中不中 rules 里的一条，同逐条 {@link matchesRule}，判很多路径时用它：正则先编好，路径只折叠一次。多数路径一条都不中，合成一条先筛；
 * 筛到的再分开判，例外只免它自己那一条
 */
export function matching(rules: readonly PathRule[], platform: HostPlatform): (path: string) => boolean {
  const keyed = (path: string) => keyOf(path, platform);
  const anyOf = (matchers: readonly PathMatcher[]): ((key: string) => boolean) => {
    if (matchers.length === 0) return () => false;
    const source = matchers.map(matcher => `(?:${sourceOf(matcher, keyed)})`).join('|');
    const any = new RegExp(source, foldsCase(platform) ? 'si' : 's');
    return key => any.test(key);
  };
  const any = anyOf(rules);
  const plain = anyOf(rules.filter(rule => !rule.except));
  const carved = rules.flatMap(rule => (rule.except ? [{ hit: anyOf([rule]), spared: anyOf(rule.except) }] : []));
  return path => {
    const key = keyed(path);
    return any(key) && (plain(key) || carved.some(({ hit, spared }) => hit(key) && !spared(key)));
  };
}

const slash = (path: string, platform: HostPlatform) => (platform === 'win32' ? path.replaceAll('\\', '/') : path);
const keyOf = (path: string, platform: HostPlatform) =>
  foldsCase(platform) ? foldPath(slash(path, platform)) : slash(path, platform);

/**
 * 路径按不分大小写的文件系统认作同名的规则折叠，折叠后相同的写法是同一个名字：比受保护的名字时，写法只差大小写、`ſ` 与 `s`、
 * 开尔文符号与 `k`、`ﬁ` 与 `fi`、`ß` 与 `ss`、组合与分解写法的，都当作同一个。依据是 macOS 的 APFS：对 0x21 至 0x1FFFF 的全部
 * 已分配字符核过，它认作同名的，折叠后都相同；多认的只有 `ı` 与 `i` 一对，判受保护的名字时多认是往拒的一边。只转小写会漏掉
 * 上面这些。不看平台，要不要折叠由调用方按平台定（{@link foldsCase}）
 */
export function foldPath(path: string): string {
  // 只有 ASCII 可见字符的（多数路径）只差大小写，照下面算也是这个结果：找受保护的文件时一个主目录要折叠几十万次
  if (/^[ -~]*$/.test(path)) return path.toLowerCase();
  return path.normalize('NFD').toLowerCase().toUpperCase().toLowerCase().normalize('NFC');
}

export interface ProtectedLists {
  readonly platform: HostPlatform;
  /**
   * 读写都要批的：命令在沙箱里跑的档位读写它都要问，沙箱里读写不了；在宿主上执行的命令（命令在宿主上跑的档位，以及批准过的
   * 宿主执行）约束不到
   */
  readonly guardReadWrite: readonly PathRule[];
  /**
   * 只有写要批的：命令在沙箱里跑的档位写它要问，沙箱里写不了。伪装裸仓库要的 HEAD 与名字不是 .git、.bare 或 <名字>.git 的 git
   * 目录由触及按这份触及的 git 目录补上
   */
  readonly guardWrite: readonly PathRule[];
}

/**
 * git 目录里写了就会被执行或读作配置的地方（接在 git 目录后面的正则）：钩子、配置、commondir（git 把它指向的目录当共用目录，
 * 配置与钩子都从那里取）；子模块的名字可以带斜杠、可以嵌套，按目录名列不全，modules 整棵都算；worktree 的管理目录本身也算，
 * 免得整棵改名到位
 */
export const GIT_DIR_LANDING =
  '(hooks(/|$)|config$|(.+/)?(config\\.worktree|commondir)$|modules(/|$)|worktrees(/[^/]+)?$)';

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
  return { ...lists, guardReadWrite: expand(lists.guardReadWrite), guardWrite: expand(lists.guardWrite) };
}

/**
 * rest 开头整段的几级（不含最后一级）各是只中那一级的余下一截，从上往下：每级是固定的名字或任一个名字 `[^/]+`，遇到别的写法就停。
 * `^/packages/[^/]+/(dist|node_modules)(/|$)` 是 `^/packages$` 与 `^/packages/[^/]+$`
 */
function leadingRests(rest: string): string[] {
  const segment = /\/([^/.*+?^${}()|[\]\\]+|\[\^\/\]\+)(?=\/)/y;
  segment.lastIndex = 1;
  const segments: string[] = [];
  for (let found = segment.exec(rest); found; found = segment.exec(rest)) segments.push(found[1]);
  return segments.map((_, i) => `^/${segments.slice(0, i + 1).join('/')}$`);
}

/**
 * 整个换掉 path 就换掉了 rule 管的那一截：rule 写成具体位置（按名字匹配的、整条正则的不算），path 不在它的例外里，是具体路径
 * 或目录加余下一截的那个目录本身或它的上级，或是余下一截开头整段的几级之一（{@link leadingRests}）
 */
function holds(rule: PathRule, path: string, platform: HostPlatform): boolean {
  if (rule.byName || 'pattern' in rule || excepted(rule, path, platform)) return false;
  if (hit({ path }, 'path' in rule ? rule.path : rule.under, platform)) return true;
  return 'under' in rule && leadingRests(rule.rest).some(rest => hit({ under: rule.under, rest }, path, platform));
}

/** path（分隔符是斜杠）的各级上级，由近到远；不含它自己与根目录 */
export function ancestorsOf(path: string): string[] {
  const out: string[] = [];
  for (let at = path.lastIndexOf('/'); at > 0; at = path.lastIndexOf('/', at - 1)) out.push(path.slice(0, at));
  return out;
}

/**
 * rules 里写成具体位置的在 {@link holds} 里的那些位置各给一条只中那一处的规则：沙箱里拒写它们，就改不了名、删不掉、建不出，
 * 里面照写（根目录改不了名、删不掉，不给）。具体的几级（规则的具体路径的上级，目录加余下一截的那个目录与它的上级）只给在可写的根 write 里、不在规则的例外里
 * 的，根外本来写不了；余下一截开头整段的几级照给，带着规则的例外
 */
function holdersIn(rules: readonly PathRule[], write: readonly string[], platform: HostPlatform): PathRule[] {
  const holders = new Map<string, PathRule>();
  const add = (holder: PathRule) => holders.set(JSON.stringify(holder), holder);
  for (const rule of rules) {
    if (rule.byName || 'pattern' in rule) continue;
    const at = slash('path' in rule ? rule.path : rule.under, platform);
    const dirs = 'path' in rule ? ancestorsOf(at) : [at, ...ancestorsOf(at)];
    for (const dir of dirs)
      if (write.some(root => hit({ path: root }, dir, platform)) && !excepted(rule, dir, platform))
        add({ under: dir, rest: '^$' });
    if ('under' in rule)
      for (const rest of leadingRests(rule.rest))
        add({ under: rule.under, rest, ...(rule.except && { except: rule.except }) });
  }
  return [...holders.values()];
}

// ════════════════════════════════════════════════════════════
// 触及
// ════════════════════════════════════════════════════════════

export interface ReachInput {
  /** 这个会话生效的档位、要人批时与联网的设置 */
  readonly tier: AccessTier;
  readonly onBoundary: BoundaryPolicy;
  readonly network: NetworkSetting;
  /** 场所的主目录，即场所的文件夹：窗口是它在场所目录下的文件夹，默认工作区是默认工作区目录，项目工作区是登记的目录 */
  readonly home: string;
  /** 会话所在场所的附加可写目录 */
  readonly extraRoots: readonly string[];
  /** 主目录与附加目录所在仓库的 git 目录（common dir），认得出是 git 目录的：写限在围栏内的档位可写，里面只有写要批的除外 */
  readonly gitDirs: readonly string[];
  /**
   * 只按它补上拦的 git 目录：主目录与附加目录往上找到的，不论认不认得出是 git 目录（认得出的另放进 gitDirs，两边都有的照 gitDirs
   * 可写）。不因它算可写；它本身与里面只有写要批的与 gitDirs 里的一样补上：沙箱里的命令改得动 git 目录里的东西，认不认得出随它变，
   * 拦不跟着变。往上找到的 `.git` 文件与解析时途经的链接也放在这里，拦的是它们本身
   */
  readonly guardOnlyGitDirs: readonly string[];
  /** 本会话临时区 */
  readonly sessionTmp: string;
  /** 沙箱里的命令联网经的公网代理 */
  readonly proxy: CommandProxy;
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
  /** folders 下合计最多多少项（文件、目录与别的项各算一个） */
  readonly entries: number;
  /** 量大小的目录：宿主给这个会话建的可写处（聊天窗口的文件夹、本会话临时区）；owner 加的附加目录不量 */
  readonly folders: readonly string[];
}

/**
 * 沙箱里的命令联网唯一连得上的本机代理（网络服务的公网代理，只放行公网）的端口；给不出时是原因（回给模型的话），这时该联网的
 * 命令按断网跑
 */
export type CommandProxy = { readonly port: number } | { readonly unavailable: string };

/** 有本地效果的档位的属性 */
type LocalTraits = Exclude<TierTraits, { readonly exec: 'none' }>;

/** 有本地效果的触及里，命令在哪执行与这一档的属性之外的各项 */
interface LocalReachBase {
  readonly onBoundary: BoundaryPolicy;
  /** 场所的主目录 */
  readonly home: string;
  /** 场所的主目录与附加目录，不论这一档写不写得 */
  readonly dirs: readonly string[];
  readonly sessionTmp: string;
  /** 围栏：场所的主目录与附加可写目录。写不限在围栏内的档位为空 */
  readonly workRoots: readonly string[];
  /**
   * 不问就能写的根：写限在围栏内的档位是围栏、仓库的 git 目录与本会话临时区；只能写临时区的档位只有本会话临时区；
   * 其余为空
   */
  readonly writable: readonly string[];
  /** 不另申请时联不联网（命令与交联网判定的工具）：属性里有 network 时按设置（设置取「按档位」时照属性），没有时为假 */
  readonly network: boolean;
  /** 沙箱里的命令联网经的公网代理 */
  readonly proxy: CommandProxy;
  /** 命令的上限：属性 limited 的档位才有 */
  readonly limits?: CommandLimits;
  /** 这份触及的两张清单：读写都要批的把本会话临时区列为例外，只有写要批的按仓库的 git 目录补上（见 resolveReach） */
  readonly lists: ProtectedLists;
}

/**
 * 有本地效果的触及：档位有本地效果的会话才有。exec 是命令在哪执行，traits 是这一档的属性：exec 就是属性里的那一项，对不上的
 * 写不出来。读限在围栏内的档位（属性 read 为 fence）必带 readRoots：读只放的根，即围栏、仓库的 git 目录、本会话临时区与插件
 * 登记的只读根；其余档位没有这一项。判定与沙箱策略的分支只看属性与随它而有的 readRoots，各根的列表与联网那一项是 resolveReach
 * 解析好的数据
 */
export type LocalReach = ReachOf<LocalTraits>;

/** 带着属性 T 的触及：按属性的各种分开 */
type ReachOf<T extends LocalTraits> = T extends LocalTraits
  ? LocalReachBase & { readonly exec: T['exec']; readonly traits: T } & (T extends { readonly read: 'fence' }
        ? { readonly readRoots: readonly string[] }
        : { readonly readRoots?: undefined })
  : never;

/** 一份触及：没有本地效果时读写执行联网一律拒 */
export type Reach = { readonly exec: 'none' } | LocalReach;

/** 没有本地效果的触及 */
export const NO_LOCAL_EFFECT: Reach = Object.freeze({ exec: 'none' });

/**
 * 解析触及：档位有本地效果的有本地效果。读写都要批的不管本会话临时区。只有写要批的按这份触及的 git 目录（gitDirs 与
 * guardOnlyGitDirs）补上：git 目录不一定叫 .git、.bare 或 <名字>.git（别的名字的裸仓库、分开放的 git 目录），它本身与它里面的
 * GIT_DIR_LANDING 照样拦；伪装裸仓库要的 HEAD 也算，.git 与 gitDirs 里的除外。.bare 与 <名字>.git 里的不除外：<名字>.git 也
 * 可能是工作树，按名字除外的是它下面任一层，那里摆得出钩子与配置不受拦的伪装裸仓库；会话自己仓库的照 gitDirs 除外。gitDirs 里
 * 的每个只由自己的那一条管：子模块的在上层仓库 git 目录的 modules/ 里，按上层的那一条是整棵拦，命令在子模块里提交不了
 */
export function resolveReach(input: ReachInput): Reach {
  const traits = TIER_TRAITS[input.tier];
  if (traits.exec === 'none') return NO_LOCAL_EFFECT;
  const byTier = traits.exec === 'sandbox' ? traits.network : undefined;
  const { home } = input;
  const fence = [...new Set([home, ...input.extraRoots])];
  const fenced = [...new Set([...fence, ...input.gitDirs, input.sessionTmp])];
  const workRoots = traits.write === 'fence' ? fence : [];
  const writable = traits.write === 'fence' ? fenced : traits.write === 'tmp' ? [input.sessionTmp] : [];
  const guardReadWrite = input.lists.guardReadWrite.map(rule => exempt(rule, [{ path: input.sessionTmp }]));
  const { platform } = input.lists;
  /**
   * 写着 GIT_DIR_LANDING 的规则让开 gitDirs 里另有一条的 git 目录：owner 是这条管的 git 目录，只让开它里面的（按这个平台比路径的
   * 写法比）；清单里的不指哪一个，都让开
   */
  const sparing = (rule: PathRule, owner?: string) =>
    exempt(
      rule,
      input.gitDirs
        .filter(dir => owner === undefined || keyOf(dir, platform).startsWith(`${keyOf(owner, platform)}/`))
        .map(path => ({ path })),
    );
  const guardWrite: PathRule[] = [
    ...input.lists.guardWrite.map(rule =>
      ('pattern' in rule ? rule.pattern : 'rest' in rule ? rule.rest : '').includes(GIT_DIR_LANDING)
        ? sparing(rule)
        : rule,
    ),
    { pattern: '/HEAD$', except: [{ pattern: '/\\.git/' }, ...input.gitDirs.map(path => ({ path }))], byName: true },
    ...[...input.gitDirs, ...input.guardOnlyGitDirs].map(dir =>
      sparing({ under: dir, rest: `^($|/${GIT_DIR_LANDING})` }, dir),
    ),
  ];
  const local: LocalReachBase = {
    onBoundary: input.onBoundary,
    home,
    dirs: fence,
    sessionTmp: input.sessionTmp,
    workRoots,
    writable,
    network: byTier !== undefined && (input.network === 'tier' ? byTier : input.network) === 'on',
    proxy: input.proxy,
    ...(traits.exec === 'sandbox' && traits.limited && { limits: input.limits }),
    lists: { ...input.lists, guardReadWrite, guardWrite },
  };
  if (traits.exec === 'host') return { ...local, exec: 'host', traits };
  return traits.read === 'fence'
    ? { ...local, exec: 'sandbox', traits, readRoots: [...new Set([...fenced, ...input.sharedReadRoots])] }
    : { ...local, exec: 'sandbox', traits };
}

/** 规则多几处例外 */
const exempt = (rule: PathRule, except: readonly PathMatcher[]): PathRule =>
  except.length > 0 ? { ...rule, except: [...(rule.except ?? []), ...except] } : rule;

/**
 * 要判的一个目标：读写的真实路径（whole 为整个换掉这个路径：改名、删除、移走的两端，只对写有意义，路径是上级的真实路径接上
 * 最后一段，最后一段是链接时就是链接本身）；读本进程的环境变量；执行一条命令（host 为要在沙箱外执行）；联网（要联网的命令，
 * 或要联网取东西存进本机的工具）
 */
export type ReachRequest =
  | { readonly effect: 'read' | 'write'; readonly path: string; readonly whole?: true }
  | { readonly effect: 'read'; readonly env: true }
  | { readonly effect: 'exec'; readonly host: boolean }
  | { readonly effect: 'network' };

/**
 * 要问的原因：越界（范围外读、范围外写、宿主执行、默认不联网时联网），与两张清单（读或写「读写都要批」里的，写「只有写要批」里的）
 */
export type ReachAskReason =
  | { readonly kind: 'boundary'; readonly target: 'read-path' | 'write-path' | 'host-exec' | 'network' }
  | { readonly kind: 'guard-read-write' | 'guard-write' };

/**
 * 判定：放行；问；拒——没有本地效果，按编号够到文件的写法（判不出是哪个路径，不可申请），终端设备（不可申请），或要人批时
 * 直接拒绝（带着本来要问的原因）
 */
export type ReachDecision =
  | { readonly verdict: 'allow' }
  | { readonly verdict: 'ask'; readonly reason: ReachAskReason }
  | { readonly verdict: 'deny'; readonly rule: 'no-local-effect' | 'by-id-path' | 'terminal-device' }
  | { readonly verdict: 'deny'; readonly rule: 'boundary-policy'; readonly reason: ReachAskReason };

const ALLOW: ReachDecision = { verdict: 'allow' };
const WRITE_PATH: ReachAskReason = { kind: 'boundary', target: 'write-path' };
const GUARD_READ_WRITE: ReachAskReason = { kind: 'guard-read-write' };

/** macOS 上按卷与文件编号够到文件的两种写法：取不到真实路径，判不出是哪个路径 */
const BY_ID_ROOTS = ['/.vol', '/.resolve'];

/**
 * macOS 上的终端设备：打开别的终端的从端就读得走那里敲的字（关了回显的口令也一样）、写得进那个终端，主端、ptmx 与控制台同理。
 * 依据是 macOS 的 /dev 下终端设备的全部写法：新式伪终端的从端 ttys 加编号（经 ptmx 分配），旧式伪终端是内核静态建好的 128 对，
 * 从端 tty、主端 pty 各接字母 p 到 w 与一位十六进制数；ptmx 分配新的伪终端；tty 是进程的控制终端；console 是控制台。串口
 * （tty.*、cu.*）不是终端，不在里面；命令要用的 /dev/null、/dev/zero、/dev/random、/dev/urandom、/dev/fd 与 /dev/std* 也不在。
 * 判定（{@link judgeReach}）与沙箱策略（alwaysDeny）用这同一份
 */
const TERMINAL_DEVICES: PathRule = {
  pattern: '^/dev/(ttys[0-9]+|tty[p-w][0-9a-f]|pty[p-w][0-9a-f]|ptmx|tty|console)$',
};

/**
 * 整份换掉一个文件时，新内容先写进同目录下这样命名的临时文件，再改名换上。macOS 上沙箱里的命令碰不得它：给它另起了名字的，换上去
 * 之后经那个名字照样改得动受保护的文件。Linux 的沙箱管不到命令跑着时新出现的路径，拦不住
 */
export const stagedName = (): string => `.aalis-${crypto.randomUUID().slice(0, 8)}.tmp`;
// macOS 沙箱的正则不认 {8} 这种次数的写法
const STAGED = { pattern: '/\\.aalis-[0-9a-f]+\\.tmp$' };

/** 目录 dir 里这样命名的临时文件（{@link stagedName}） */
export const stagedIn = (dir: string): PathRule => ({ under: dir, rest: `^${STAGED.pattern}` });

/**
 * 判一个目标放行、问或拒。没有本地效果的一律拒；命令在宿主上跑的档位（全机）一律放行，两张清单也不拦；其余按属性：
 * - macOS 上按编号够到文件的写法（BY_ID_ROOTS 下的路径）与终端设备（{@link TERMINAL_DEVICES}）读写一律拒；
 * - 两张清单不论在不在围栏内都要问：读写都要批的读与写都问，排在只有写要批的与可写的根之前；只有写要批的写要问；读环境变量与读
 *   「读写都要批」里的同样问（里面有密钥）；
 * - 整个换掉一个路径（whole）时，它装着某张清单里一条写成具体位置的规则管的那一截的（{@link holds}：具体路径或目录加余下一截的
 *   那个目录本身与上级，余下一截开头整段的几级），按那张清单问：换掉它就换掉了里面受保护的那一截，不用写它本身。
 */
export function judgeReach(reach: Reach, request: ReachRequest): ReachDecision {
  if (reach.exec === 'none') return { verdict: 'deny', rule: 'no-local-effect' };
  if (reach.exec === 'host') return ALLOW;
  const { lists } = reach;
  // 要人批时直接拒绝的，要问的直接拒
  const ask = (reason: ReachAskReason): ReachDecision =>
    reach.onBoundary === 'deny' ? { verdict: 'deny', rule: 'boundary-policy', reason } : { verdict: 'ask', reason };
  const within = (root: string, path: string) => matchesRule({ path: root }, path, lists.platform);
  const listed = (rules: readonly PathRule[], path: string) =>
    rules.some(rule => matchesRule(rule, path, lists.platform));
  const replaces = (rules: readonly PathRule[], path: string) => rules.some(rule => holds(rule, path, lists.platform));
  if ('path' in request && lists.platform === 'darwin' && BY_ID_ROOTS.some(root => within(root, request.path)))
    return { verdict: 'deny', rule: 'by-id-path' };
  if ('path' in request && lists.platform === 'darwin' && listed([TERMINAL_DEVICES], request.path))
    return { verdict: 'deny', rule: 'terminal-device' };
  switch (request.effect) {
    case 'read': {
      if ('env' in request) return ask(GUARD_READ_WRITE);
      const { path } = request;
      if (listed(lists.guardReadWrite, path)) return ask(GUARD_READ_WRITE);
      return reach.readRoots && !reach.readRoots.some(root => within(root, path))
        ? ask({ kind: 'boundary', target: 'read-path' })
        : ALLOW;
    }
    case 'exec':
      return request.host ? ask({ kind: 'boundary', target: 'host-exec' }) : ALLOW;
    case 'network':
      return reach.network ? ALLOW : ask({ kind: 'boundary', target: 'network' });
    case 'write': {
      const { path } = request;
      if (listed(lists.guardReadWrite, path) || (request.whole && replaces(lists.guardReadWrite, path)))
        return ask(GUARD_READ_WRITE);
      if (listed(lists.guardWrite, path) || (request.whole && replaces(lists.guardWrite, path)))
        return ask({ kind: 'guard-write' });
      return reach.writable.some(root => within(root, path)) ? ALLOW : ask(WRITE_PATH);
    }
  }
}

/** 批过的目标里此刻仍要问的：只有这些算数，不越过此刻的拒 */
const grantedOf = (reach: Reach, approved: readonly ReachRequest[]) =>
  approved.filter(request => judgeReach(reach, request).verdict === 'ask');

/**
 * 把一次调用批过的目标并进触及，读与写各并各的（effect）。此刻仍要问的才并：
 * - 批过的路径进可读（读限在围栏内的档位）或可写的根；
 * - 两张清单里中了它的规则，把它与它下面列为例外：批的是受保护的目录，下面也放开，另有规则管的照样要问；
 * - 按整个换掉批的（whole），装着它管的那一截的规则只把这一处列为例外：换得掉它，里面受保护的照样要问。
 *
 * 存储兜底判的与沙箱策略放的都从这里取，两边放开的是同一片地方
 */
export function withApproved<R extends Reach>(
  reach: R,
  approved: readonly ReachRequest[],
  effect: 'read' | 'write',
): R {
  if (reach.exec !== 'sandbox') return reach;
  const { lists } = reach;
  const targets = grantedOf(reach, approved).flatMap(request =>
    'path' in request && request.effect === effect ? [request] : [],
  );
  const open = (rule: PathRule) =>
    exempt(
      rule,
      targets.flatMap(({ path, whole }): PathMatcher[] => {
        if (matchesRule(rule, path, lists.platform)) return [{ path }];
        return whole && holds(rule, path, lists.platform) ? [{ under: path, rest: '^$' }] : [];
      }),
    );
  const paths = targets.map(({ path }) => path);
  return {
    ...reach,
    ...(effect === 'write' && { writable: [...reach.writable, ...paths] }),
    ...(effect === 'read' && reach.readRoots && { readRoots: [...reach.readRoots, ...paths] }),
    lists: { ...lists, guardReadWrite: lists.guardReadWrite.map(open), guardWrite: lists.guardWrite.map(open) },
  };
}

// ════════════════════════════════════════════════════════════
// 沙箱策略
// ════════════════════════════════════════════════════════════

/**
 * 沙箱策略：只由触及生成，工具不自己拼。各段的先后（后面的压过前面的），生成器照这个顺序翻译：
 * - 读：默认可读（有 readWithin 时默认拒，只放它列的根与命令运行少不了的系统目录、工具链目录）→ readDeny 拒读内容、拒列目录，
 *   属性（有没有、大小、时间）照旧看得到：列它的上级（ls -la）要查它的属性，查不到就报错退出；
 * - 写：默认拒 → write 放 → writeDeny 拒；
 * - 最后 alwaysDeny 读写一律拒，前面放的都放不回。
 */
export interface SandboxPolicy {
  /**
   * 有这一项时读默认拒，只放它列的根（读限在围栏内的档位），含这条命令批过的读；命令运行少不了的系统目录与工具链目录由生成器另放，
   * 不在这里列。没有时默认可读
   */
  readonly readWithin?: readonly string[];
  /** 读写都要批的（规则自带例外，本会话临时区与这条命令批过的读在例外里） */
  readonly readDeny: readonly PathRule[];
  /** 可写的根，含这条命令批过的写 */
  readonly write: readonly string[];
  /** write 里这条命令批过的：还没有的，命令要建得出它。会话自己的根不在盘上的，不为它放开别处 */
  readonly approvedWrite: readonly string[];
  /**
   * 两张清单里的都拒写，本会话临时区与这条命令批过的写在例外里；另有整个换掉就换掉了写成具体位置的那些管的一截的位置（只中那一
   * 处的规则，具体的几级只列在可写的根里的）。依赖包里同名的不放：改名只核两端的路径，放了就能在那里摆好、把上级目录改名挪到别处
   */
  readonly writeDeny: readonly PathRule[];
  /**
   * 排在读写各段之后、读写一律拒的：macOS 上的终端设备（与判定直接拒的是同一份）与整份写的临时文件（{@link stagedName}）；别的系统
   * 上为空
   */
  readonly alwaysDeny: readonly PathRule[];
  /**
   * 命令联网：off 不联网；联网时出网只连得上本机 proxyPort 上的公网代理，直连别处、连本机别的端口都拒。命令自己起的服务能不能
   * 监听、谁连得上由沙箱定
   */
  readonly network: 'off' | { readonly proxyPort: number };
  /**
   * 可连的 unix socket 所在的目录：围栏各根（workRoots，不含仓库的 git 目录与批过的写）与本会话临时区，其余一律拒连，与 network
   * 无关
   */
  readonly unixSockets: readonly string[];
  /** 会话的主目录与附加目录，不论写不写得：要在盘上找出各条规则中了哪些的沙箱，每次都到这里面现找 */
  readonly dirs: readonly string[];
}

/**
 * 沙箱里的命令该不该联网：命令在沙箱里跑，会话的设置让它联网，或 approved（这条命令批过的目标）里的联网此刻仍要问。只看许不许，
 * 连不连得上看有没有公网代理（{@link CommandProxy}）
 */
export function commandOnline(reach: Reach, approved: readonly ReachRequest[]): boolean {
  if (reach.exec !== 'sandbox') return false;
  return reach.network || grantedOf(reach, approved).some(request => request.effect === 'network');
}

/**
 * 按触及生成这条命令的沙箱策略；命令不在沙箱里执行的触及（没有本地效果，或命令在宿主上跑的档位）没有沙箱策略。approved 是这条
 * 命令批过的目标，读与写各自先并进触及（{@link withApproved}），策略按并过的算；该联网（{@link commandOnline}）且有公网代理时联网，
 * 只连得上它
 */
export function sandboxPolicyOf(reach: Reach, approved: readonly ReachRequest[] = []): SandboxPolicy {
  if (reach.exec !== 'sandbox') throw new Error(`这次调用的命令不在沙箱里执行（${reach.exec}），没有沙箱策略`);
  const reading = withApproved(reach, approved, 'read');
  const writing = withApproved(reach, approved, 'write');
  const writeGuards = [...writing.lists.guardReadWrite, ...writing.lists.guardWrite];
  return {
    ...(reading.readRoots && { readWithin: reading.readRoots }),
    readDeny: reading.lists.guardReadWrite,
    write: writing.writable,
    approvedWrite: writing.writable.slice(reach.writable.length),
    writeDeny: [...writeGuards, ...holdersIn(writeGuards, writing.writable, reach.lists.platform)],
    alwaysDeny: reach.lists.platform === 'darwin' ? [TERMINAL_DEVICES, STAGED] : [],
    network: commandOnline(reach, approved) && 'port' in reach.proxy ? { proxyPort: reach.proxy.port } : 'off',
    unixSockets: [...reach.workRoots, reach.sessionTmp],
    dirs: reach.dirs,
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
 * exec、require、permitted、sandboxPolicy 与 processEnv 每次按会话当时的设置重算，改档立即生效。签发时没有本地效果的凭据
 * 在这次调用里一直没有：主目录与本会话临时区是签发时备的
 */
export interface ReachCredential {
  readonly [REACH_CREDENTIAL]: true;
  /** 命令跑在哪种系统上：起命令的照它选 shell、比环境变量名 */
  readonly platform: HostPlatform;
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
  /**
   * 沙箱里的命令此刻该联网（{@link commandOnline}，含这次调用批过的联网）却没有公网代理可连时的原因：这时命令按断网起，起命令的把它
   * 写进回给模型的结果。别的时候没有
   */
  readonly networkUnavailable?: string;
  /** 模型给的路径取规整后的绝对路径：相对的接在 cwd 后，没给的（含空串）就是 cwd；签发时没有本地效果的接在根上 */
  at(input: string | undefined): string;
  /**
   * 一起判这次调用要碰的全部目标，路径先取规整后的真实路径（不存在的按它之后会落在的地方取；whole 的取上级的真实路径接上最后
   * 一段，最后一段是链接时不跟随，判的是链接本身）。有拒的回第一个拒的话。给了
   * approve（工具传调用上下文的 approveFor）的，各项换成判定一起交给它，都是放行：inRange 为档位许可这一项（判定放行），要问
   * 的不在范围内、带 ask（这一项与原因）；它准了就放行，要问的路径记作这次调用批过的一次性目标，它不准回它的原因。没给的，有要问的回要 owner
   * 批准、这里没有可用的审批
   */
  require(
    requests: readonly ReachRequest[],
    approve?: (judgments: readonly Judgment[], reason?: string) => Promise<Verdict>,
  ): Promise<ReachVerdict>;
  /**
   * 存储兜底：判一个绝对路径此刻能不能读写，路径同样先规整（whole 的同样只取上级的真实路径）；whole 同 {@link ReachRequest}
   * （整个换掉这个路径：改名、删除、移走的两端）。认这次调用批过的一次性目标（{@link withApproved}）。不许的交回 undefined。
   * 许的交回 path，判的那个真实路径：要碰就按它碰，交进来的那个写法上级可能在判的那一刻是指到别处的链接、判完又换了回来；许写的写完了（成没成
   * 都算）调 wrote，移成了的先调移到的那一端，带上 from：原来在哪。在这之前，沙箱不把新出现的它当成命令建的；移过来的目录里原有的，也认得出。
   * 路径在的盘没有回话（如断开的网络盘）时抛错，消息是原因：要在一个目录里起进程的，起之前先经它判一次
   */
  permitted(
    effect: 'read' | 'write',
    path: string,
    whole?: true,
  ): Promise<{ readonly path: string; wrote(from?: string): void } | undefined>;
  /** 这条命令的沙箱策略，带上这次调用批过的目标（见 {@link sandboxPolicyOf}）；只在 exec 为 sandbox 时可取 */
  sandboxPolicy(): SandboxPolicy;
  /**
   * 子进程环境：取自 owner 的 login shell，宿主执行用在用户主目录下取的、完整的；沙箱内是同一份（工作区的会话另按场所的目录取，
   * 认得到项目里按目录选的工具链），只去掉本实例的变量（api-host-paths 的 envPrefix 开头的）、SSH_AUTH_SOCK 与代理变量一族（api-process 的
   * withoutProxyVariables），再注入沙箱要的几项，这条命令的沙箱策略联网时另写上指向公网代理的代理变量。不带登录环境、只留找命令
   * 与用户名的几项的：这一轮不是 owner 自己的；读限在围栏内的档位在沙箱里（HOME 指向本会话临时区）。此刻没有本地效果的抛错，
   * 取的期间关掉的同样抛错。要哪一种环境由调用方给，不核对它与此刻命令在哪跑对不对得上（批准过的宿主执行要用完整的）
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
   * 按一次工具调用签发凭据：档位等三项设置按这次调用的会话与入口平台读，场所与附加目录取会话管理里的记录，不看
   * 这一轮是谁。没有本地效果的调用拿到 exec 为 none 的凭据。子会话找不到根会话时（沿父会话链往上，有一级父会话不在会话表里）
   * 判不出它的场所，签发的凭据没有本地效果。入口平台缺省时按 'unknown' 读，与执行器交给守卫的写法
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
   * 这个会话此刻生效的档位与审批设置，按会话与入口平台读：执行守卫据它判免不免确认、要人批的出不出卡，并在卡没结时比较它有没有变
   */
  boundaryOf(sessionId: string, platform: string): SessionBoundary;
  /**
   * 场所的主目录：窗口是按窗口键的三段算出的文件夹，默认工作区是默认工作区目录，项目工作区是登记的目录。按此刻登记的工作区
   * 现算；窗口键拆不成三段、工作区对不上任何登记着的工作区时抛错。文件夹不保证已经建出
   */
  homeOf(place: Place): string;
  /** 判人给的一个目录能不能当项目工作区，只判不写 */
  checkDir(given: string): Promise<DirCheck>;
  /**
   * 给场所加一个附加目录：先照项目工作区的各条判，再判与场所的主目录或已有的附加目录重叠；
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
   * 登记一个给命令只读的根：读限在围栏内的档位里判定与沙箱都可读、不可写；用于插件交给
   * 命令用的文件（如技能自带的脚本）。给绝对路径，按它的真实路径算；同一个根登记几次就要撤回几次才去掉。返回撤回
   */
  shareReadRoot(path: string): () => void;
}

/**
 * 触及的业务层：只读根的登记在这里校验，归属这次激活，提供者换人自动重挂，随激活撤回；同一次激活重复登记同一个根只算一次
 */
export const reach = defineService<ReachService, ReachService>('reach', port => {
  const roots = port.registrar<string>({ key: path => path, register: (service, path) => service.shareReadRoot(path) });
  return Object.assign(Object.create(port.provider) as ReachService, {
    shareReadRoot(path: string) {
      // 绝对路径：POSIX 的 /，Windows 的盘符或 UNC
      if (!/^(\/|[A-Za-z]:[\\/]|\\\\)/.test(path)) throw new Error(`只读根要给绝对路径：${path}`);
      return roots.add(path);
    },
  });
});
