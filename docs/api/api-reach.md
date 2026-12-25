# api-reach — 触及契约

**包名**：`@aalis/api-reach`  
**源码**：`packages/api-reach/src/index.ts`  
**实现**：纯函数与类型，`reach` 服务由 [`@aalis/plugin-reach`](../plugins/plugin-reach.md) 提供；凭据只由它构造

## 概述

触及回答「这一次工具调用最多能碰本机的什么」，只看会话此刻生效的档位与设置，不看这一轮是谁：谁能做由权限服务的门槛管（见 [api-authority](./api-authority.md)）。没有本地效果的档位（关闭档）一律没有；找不到根会话的子会话（沿父会话链往上，有一级父会话不在会话表里）判不出场所，也没有。有本地效果的，再按档位收窄。

本包有类型、纯函数与服务描述符：

- 档位与会话的审批设置；
- `resolveReach` 解析出一份触及，`judgeReach` 判一个目标放行、问或拒；
- 两张受保护清单（读写都要批的、只有写要批的）：由触及服务的提供者按部署算好交给 `resolveReach`，`matchesRule` 判一个路径落不落在某条规则里，`foldPath` 是不分大小写的平台（`foldsCase` 判）上比较路径用的折叠，`ancestorsOf` 列出一个路径的各级上级；
- `withApproved` 把一次调用批过的目标并进触及；`sandboxPolicyOf` 按触及生成沙箱策略；
- 触及凭据 `ReachCredential` 的类型与品牌符号；
- 触及服务 `reach`：按一次工具调用签发凭据；给出场所的主目录；判人给的一个目录能不能当项目工作区，给场所增删附加目录。

文件工具、`cd`、`exec`、下载与 office 的读写经 `forCall` 取凭据（多经 [api-storage](./api-storage.md#碰本机的一次调用) 的 `localCall`），存储经本机文件视图认它（见 [api-storage](./api-storage.md#本机文件视图)），沙箱经 `sandboxPolicy` 与 `processEnv` 认它（见 [sandbox 服务](../services/sandbox.md)）。要问的目标经 `require` 的 `approve` 交给权限守卫（工具传调用上下文的 `approveFor`），没给的判不行（回「这里没有可用的审批」）。

路径一律是真实路径：符号链接已解开；目标不存在时，取最近存在的祖先的真实路径，再接上后面不存在的各段（只交祖先本身的话，新建的受保护文件按名字匹配不上）。纯函数收的由调用方取好再交进来；凭据的 `require`、`permitted` 收绝对路径，自己取；触及服务的 `checkDir`、`addDir`、`removeDir` 例外，收的是人给的写法。macOS 与 Windows 上比较不分大小写（路径按 `foldPath` 折叠后比，见「两张清单」），Windows 上反斜杠按斜杠比较。

## 档位与审批设置

```ts
const ACCESS_TIERS = ['off', 'readonly', 'isolated', 'workspace', 'full'] as const; // 按从低到高列出
type AccessTier = (typeof ACCESS_TIERS)[number];

type TierTraits =
  | { exec: 'none' }                        // 这一档没有本地效果，别的属性都没有
  | { exec: 'host';                         // 命令在宿主上跑：宿主上的命令约束不到，
      read: 'all'; write: 'all' }           //   读与不问就能写的范围只能是全机
  | { exec: 'sandbox';                      // 命令在沙箱里跑
      read: 'fence' | 'all';                // 可读：只有围栏、仓库的 git 目录与本会话临时区，或全机（减读写都要批的）
      write: 'tmp' | 'fence';               // 不问就能写：本会话临时区、围栏；没有全机（沙箱里的命令写不了全机）
      network: 'on' | 'off';                // 联网（设置取「按档位」时的值），只有这一种有
      limited: boolean };                   // 命令受上限（CommandLimits），只有这一种有
const TIER_TRAITS: Readonly<Record<AccessTier, TierTraits>>;

type BoundaryPolicy = 'ask' | 'deny';        // 要人批时：出卡问，或一律直接拒绝
interface SessionBoundary {                  // 会话此刻的档位与两项审批设置
  tier: AccessTier;
  onBoundary: BoundaryPolicy;
  noConfirm: boolean;                        // 免确认：够门槛的不问直接做，不够门槛的直接拒，不出卡
}
type NetworkSetting = 'tier' | 'on' | 'off'; // 联网的设置：按档位、开、关
```

五档的先后只是列出的次序，排在前面的不一定更窄：只读档读得到全机而隔离档读不到，隔离档不问就能写围栏而只读档不能。属性表与它的每一项都冻结，表没有原型（按不是档位名的字符串取不到东西，解析时抛错）。判定、沙箱策略与凭据只读档位的属性，不比较档位名。参考实现里档位、「要人批时」「免确认」与联网是按会话的设置：档位没设时按受众（受众里有别人的会话是隔离档，别的是工作区档），「要人批时」问，「免确认」关，联网按档位（见 [plugin-reach](../plugins/plugin-reach.md)）。

| 档位 | 命令在哪跑 | 读 | 不问就能写 | 联网 |
|---|---|---|---|---|
| 关闭 `off` | 没有本地效果 | | | |
| 只读 `readonly` | 沙箱 | 全机减读写都要批的 | 本会话临时区 | 关（`off`），设置可以开 |
| 隔离 `isolated` | 沙箱 | 围栏、仓库的 git 目录、本会话临时区，减读写都要批的 | 围栏、仓库的 git 目录、本会话临时区 | 关（`off`），设置可以开 |
| 工作区 `workspace` | 沙箱 | 全机减读写都要批的 | 围栏、仓库的 git 目录、本会话临时区 | 开（`on`），设置可以关 |
| 全机 `full` | 宿主 | 全机 | 全机 | 没有这一项 |

- 围栏是场所的主目录与附加可写目录。
- 两张受保护清单在命令进沙箱的三档里不论在不在围栏内都要问（读写都要批的读、写都问，只有写要批的写才问），全机档不拦；沙箱里的命令读写不了读写都要批的、写不了只有写要批的（见「沙箱策略」）；在宿主上执行的命令（全机档的，以及批准过的宿主执行）约束不到。
- 「要人批时」为 `deny`（直接拒绝）时，要问的直接拒。
- 命令受上限的只有隔离档（属性 `limited`，见下文「命令的上限」）。
- 设置关着联网的，单条命令仍可申请联网，交联网判定的工具（往文档里插网址图片、按网址下载）要问。沙箱里的命令联网时只连得上网络服务给的公网代理（只放行公网），见「沙箱策略」。
- 执行守卫按 `boundaryOf` 交的审批设置判：「要人批时」为 `deny` 时，门槛不够或要确认的工具调用直接拒、不出审批卡；「免确认」（`noConfirm`）开着、「要人批时」不是 `deny` 时不出卡，够门槛的直接做，不够的直接拒；判定要问的只有这一轮的人全是 owner 才直接做，否则直接拒。档位不管确认：全机档里声明了要确认的操作照样问。

## 解析与判定

```ts
interface ReachInput {
  tier: AccessTier;                     // 这个会话生效的档位、要人批时与联网的设置
  onBoundary: BoundaryPolicy;
  network: NetworkSetting;
  home: string;                         // 主目录：场所的文件夹
  extraRoots: readonly string[];        // 会话所在场所的附加可写目录
  gitDirs: readonly string[];           // 主目录与附加目录所在仓库的 git 目录（common dir），认得出的
  guardOnlyGitDirs: readonly string[];  // 只按它补上拦、不因它算可写的 git 目录：往上找到的，不论认不认得出；往上找到的 .git 文件与途经的链接也放这里
  sessionTmp: string;                   // 本会话临时区
  proxy: CommandProxy;                  // 沙箱里的命令联网经的公网代理
  sharedReadRoots: readonly string[];   // 插件登记的只读根：读限在围栏内的档位可读，不可写
  limits: CommandLimits;                // 命令的上限：属性 limited 的档位用它
  lists: ProtectedLists;
}

interface CommandLimits {
  seconds: number;                      // 一条命令从起到停最多多少秒，转到后台的接着算
  cpuSeconds: number;                   // 每个进程最多用多少秒 CPU
  bytes: number;                        // folders 合计最多多少字节，单个文件也不超过它
  entries: number;                      // folders 下合计最多多少项（文件、目录与别的项各算一个）
  folders: readonly string[];           // 量大小的目录：宿主给这个会话建的可写处
}

// 沙箱里的命令联网唯一连得上的本机代理（网络服务的公网代理）的端口；给不出时是原因（回给模型的话），这时该联网的命令按断网跑
type CommandProxy = { port: number } | { unavailable: string };

function resolveReach(input: ReachInput): Reach;   // NO_LOCAL_EFFECT（{ exec: 'none' }）或 LocalReach
function judgeReach(reach: Reach, request: ReachRequest): ReachDecision;
```

**上限**：档位有本地效果（属性的 `exec` 不是 `none`）时有本地效果，`exec` 照属性为 `sandbox` 或 `host`。没有本地效果的一档解析成冻结的 `NO_LOCAL_EFFECT`（`{ exec: 'none' }`），读写执行联网一律拒（`no-local-effect`），不可申请。

**有本地效果的触及**（`LocalReach`）带这一档的属性 `traits`；围栏 `workRoots`（写不限在围栏内的档位为空）；不问就能写的根 `writable`；读只放的根 `readRoots`（围栏、仓库的 git 目录、本会话临时区与 `sharedReadRoots`：读限在围栏内的档位必有，读只放这些根；别的档位没有）；不另申请时联不联网 `network`（命令与交联网判定的工具）（`traits` 里有 `network` 时按设置，设置取 `tier` 时照 `traits`；没有时为假）；输入的公网代理 `proxy`（原样）；属性 `limited` 的档位带命令的上限 `limits`（输入的原样）。判定与沙箱策略的分支只看属性，各根的列表与联网那一项是 `resolveReach` 解析好的数据。

**这份触及的受保护清单**：`LocalReach.lists` 由输入的两张清单得来。读写都要批的一张，输入的各条都添上本会话临时区作例外。只有写要批的一张，输入的各条按原来的次序在前，其中写着 `GIT_DIR_LANDING` 的添上 `gitDirs` 里的各个 git 目录作例外（这些目录由下面另补的各条管）；输入的各条之后按 `gitDirs` 与 `guardOnlyGitDirs` 补上两类：git 目录不一定叫 `.git`（裸仓库加 worktree、`--separate-git-dir`），每个 git 目录本身与它里面写了就会被执行或读作配置的地方（`GIT_DIR_LANDING`，见下文「两张清单」）照样拦；把目录伪装成裸仓库少不了的 `HEAD` 也算（按名字写的），`.git` 与 `gitDirs` 里的除外。`guardOnlyGitDirs` 里的只补这些、不因它算可写（两边都有的照 `gitDirs` 可写）：沙箱里的命令改得动 git 目录里的东西，认不认得出随它变，拦不跟着变；放在这里的 `.git` 文件与链接，补上的那条管的是它本身。

**要判的目标**：

```ts
type ReachRequest =
  | { effect: 'read' | 'write'; path: string; whole?: true } // whole：整个换掉这个路径（改名、删除、移走的两端），只对写有意义
  | { effect: 'read'; env: true }                    // 读本进程的环境变量
  | { effect: 'exec'; host: boolean }                // host：要在沙箱外执行
  | { effect: 'network' };                            // 要联网：命令，或联网取东西存进本机的工具
```

**判定**：放行；问（带原因）；拒（带规则）。

```ts
type ReachAskReason =
  | { kind: 'boundary'; target: 'read-path' | 'write-path' | 'host-exec' | 'network' } // 越界
  | { kind: 'guard-read-write' | 'guard-write' };                    // 两张受保护清单

type ReachDecision =
  | { verdict: 'allow' }
  | { verdict: 'ask'; reason: ReachAskReason }
  | { verdict: 'deny'; rule: 'no-local-effect' | 'by-id-path' | 'terminal-device' } // 没有本地效果、按编号够到文件的写法或终端设备；不可申请
  | { verdict: 'deny'; rule: 'boundary-policy'; reason: ReachAskReason }; // 要人批时直接拒绝
```

各条怎么判：没有本地效果的一律拒；命令在宿主上跑的档位（全机）一律放行，受保护清单也不拦。命令在沙箱里跑的档位：

- macOS 上按卷与文件编号够到文件的两种写法（`/.vol`、`/.resolve` 下的路径）取不到真实路径、判不出是哪个路径，读写一律拒（`by-id-path`）。
- macOS 上的终端设备读写一律拒（`terminal-device`）：打开别的终端就读得走那里敲的字（关了回显的口令也一样）、写得进那个终端。按 `/dev` 下终端设备的全部写法列：新式伪终端的从端 `ttys` 加编号，旧式伪终端的从端 `tty` 与主端 `pty` 各接 `p` 到 `w` 与一位十六进制数，`ptmx`，控制终端 `tty`，控制台 `console`；串口（`tty.*`、`cu.*`）不在里面，命令要用的 `/dev/null`、`/dev/zero`、`/dev/random`、`/dev/urandom`、`/dev/fd`、`/dev/std*` 也不在。沙箱策略的 `alwaysDeny` 是同一份。
- 写一个路径依次看：读写都要批的，本会话临时区除外（问，`guard-read-write`，与读同样）→ 只有写要批的（问，`guard-write`）→ 在不问就能写的根里放行 → 其余为范围外写（`write-path`）。整个换掉一个路径时，它装着哪张清单里某条写成具体位置的规则管的那一截，就按那张清单同样问：换掉它就换掉了里面受保护的那一截，不用写它本身。装着的位置：以具体路径为根的规则（`{ path }`），是根本身或上级；目录加余下一截的规则（`{ under, rest }`），是那个目录本身或上级，以及余下一截开头整段的几级（每级是固定的名字或任一个名字 `[^/]+`，遇到别的写法就停，如 `^/packages/[^/]+/(dist|node_modules)(/|$)` 是 `packages` 与 `packages/<包>`）。按名字匹配的、整条正则的规则不这样算。
- 读：本会话临时区总读得到；读写都要批的要问（`guard-read-write`）；属性写着读限在围栏内（`read: 'fence'`）的，路径不在 `readRoots` 里要问（`read-path`）；其余放行。
- 执行：申请在宿主上执行的要问（`host-exec`）；其余放行。
- 联网：触及的 `network` 为假时要问（`network`），其余放行。
- 读环境变量（里面有密钥）：与读那些读写都要批的同样问（`guard-read-write`）。

## 两张清单

```ts
type PathMatcher =
  | { path: string }                 // 这个路径与它下面的全部
  | { pattern: string }              // 对整条路径的正则
  | { under: string; rest: string }; // 只看 under 这个目录与它下面的；rest 是对去掉 under 之后余下那一截的正则
type PathRule = PathMatcher & { except?: readonly PathMatcher[]; byName?: true }; // byName：按名字匹配写的

interface ProtectedLists {
  platform: HostPlatform;
  guardReadWrite: readonly PathRule[]; // 读写都要批的
  guardWrite: readonly PathRule[];     // 只有写要批的
}

const GIT_DIR_LANDING: string; // git 目录里写了就会被执行或读作配置的地方，接在 git 目录后面的正则
function withRealRoots(lists: ProtectedLists, realOf: (path: string) => string | undefined): ProtectedLists;
type HostPlatform = // 主机的操作系统，取值同 Node 的 process.platform
  'aix' | 'android' | 'cygwin' | 'darwin' | 'freebsd' | 'haiku' | 'linux' | 'netbsd' | 'openbsd' | 'sunos' | 'win32';
function matchesRule(rule: PathRule, path: string, platform: HostPlatform): boolean;
function matching(rules: readonly PathRule[], platform: HostPlatform): (path: string) => boolean; // 同逐条 matchesRule，判很多路径时用
function sourceOf(matcher: PathMatcher, written?: (dir: string) => string): string; // 去掉例外后的正则源码，给沙箱的生成器
function foldsCase(platform: HostPlatform): boolean; // macOS 与 Windows 为真：比路径不分大小写，先折叠
function foldPath(path: string): string;   // 按不分大小写的文件系统认作同名的规则折叠
function ancestorsOf(path: string): string[]; // 各级上级，由近到远；不含它自己与根目录
function stagedName(): string;             // 整份写的临时文件的名字：先写它再改名换上，macOS 上沙箱里的命令碰不得它
function stagedIn(dir: string): PathRule;  // 目录 dir 里这样命名的临时文件
```

两张清单由触及服务的提供者按部署算好交来（参考实现的内置类别与写法见 [plugin-reach](../plugins/plugin-reach.md#受保护的路径)）。`byName` 标按名字匹配写的规则（正则，不指具体位置，如任何目录下的 `.env*`）：只管匹配上的路径。没有这一项的是写成具体位置的：整个换掉装着它的那几级也要问（见上文「解析与判定」），沙箱里那几级不能改名、删除、新建（见「沙箱策略」的 `writeDeny`）。判定按 JS 正则比（macOS 与 Windows 上不分大小写，点号也中换行），沙箱的生成器把同一条原样交给系统，两边意思要相同：只用两边都认的写法（参考实现收的子集见 [plugin-reach](../plugins/plugin-reach.md#受保护的路径)；`\d` 这类、`{n}` 计数、`(?` 开头的分组、中间的 `^` 在 macOS 的沙箱里意思不同）。要锚在某个目录上的正则用 `under` 加 `rest` 给（`rest` 以 `^` 开头；余下那一截在目录本身是空串，否则以斜杠开头），不把路径拼进 `pattern`：目录才能按真实路径补。

`withRealRoots` 按真实路径补上链接出去的根，路径上有符号链接、`realOf` 给出的真实路径与写法不同的才补：以具体路径为根的规则（`{ path }`）按真实路径再加一份同样的规则，根下的例外随根挪过去；按正则写的规则，例外里以具体路径给的再加一项真实路径（正则按真实路径也中的时候，例外才对得上），只看某个目录下面的（`under`）另按那个目录的真实路径再加一份。真实路径要碰文件系统，由调用方在激活时取好（触及插件；还不存在的，取最近存在的上级的真实路径、接上余下各段，上级或它自己是断掉的链接时顺着指向处取；取不到的不给），之后链接改指向不跟踪。目录可能链接到别处的，提供者以它为根单列一条，才能按真实路径补上。

`foldPath` 把路径按不分大小写的文件系统认作同名的规则折叠（先分解，转小写、转大写、再转小写，最后合成）：写法只差大小写、`ſ` 与 `s`、开尔文符号与 `k`、`ﬁ` 与 `fi`、`ß` 与 `ss`、组合与分解写法的，折叠后相同。依据是 macOS 的 APFS：对 0x21 至 0x1FFFF 的全部已分配字符核过，它认作同名的折叠后都相同，多认的只有 `ı` 与 `i` 一对，比受保护的名字时多认是往拒的一边；只转小写会漏掉上面这些。`matchesRule` 在 `foldsCase` 为真的平台（macOS 与 Windows）上用它折叠两边的路径；正则本身不折叠，照旧不分大小写去比折叠后的路径，所以正则要与它折叠后的写法逐字对得上（不分大小写地比），写法相同的路径才命中。Linux 上不折叠。

**读写都要批的**（`guardReadWrite`）：命令在沙箱里跑的档位读写它都要问，本会话临时区除外（`resolveReach` 把它列为这些规则的例外）；沙箱里的命令读不到内容、列不出、写不了，只看得到属性（有没有、大小、时间）。项目里的 `.env` 在围栏里也一样。

**只有写要批的**（`guardWrite`）：存下就会被自动执行或生效的地方。命令在沙箱里跑的档位写它要问，沙箱里的命令写不了。`GIT_DIR_LANDING` 是 git 目录里的这类地方：钩子、配置、`config.worktree`、`commondir`（git 把它指向的目录当共用目录，配置与钩子都从那里取）、整棵 `modules/**`（子模块的名字可以带斜杠、可以嵌套，按目录名列不全），`worktrees` 与 `worktrees/<名>` 这两级目录本身；`resolveReach` 按会话的 git 目录补规则时用它，提供者给 `.git` 的条目时也可以用。`gitDirs` 里的 git 目录各由自己的那一条管，写着 `GIT_DIR_LANDING` 的别的规则让开它：子模块的 git 目录在上层仓库的 `modules/**` 里，照上层的规则是整棵拦，命令在子模块里提交不了。

## 沙箱策略

```ts
interface SandboxPolicy {
  readWithin?: readonly string[];       // 有这一项时读默认拒、只放它列的根（系统目录与工具链目录由生成器另放）；没有时默认可读
  readDeny: readonly PathRule[];        // 读写都要批的：拒读内容、拒列目录，属性照旧看得到
  write: readonly string[];             // 可写的根，含这条命令批过的写
  approvedWrite: readonly string[];     // write 里这条命令批过的：还没有的，命令要建得出它；会话自己的根不在盘上的，不为它放开别处
  writeDeny: readonly PathRule[];       // 两张清单里的都拒写，连同装着写成具体位置的那些的那几级
  alwaysDeny: readonly PathRule[];      // 排在读写各段之后、读写一律拒：macOS 上的终端设备（判定的 terminal-device 同一份）与整份写的临时文件，别的系统上为空
  network: 'off' | { proxyPort: number }; // 联网时出网只连得上本机 proxyPort 上的公网代理
  unixSockets: readonly string[];       // 可连的 unix socket 所在目录：围栏各根（workRoots）与本会话临时区
  dirs: readonly string[];              // 会话的主目录与附加目录，不论写不写得：要在盘上找出规则中了哪些的沙箱，每次都到这里面现找
}

// 把批过的读（或写）并进触及，交回并过的一份；存储兜底与沙箱策略都从这里取
function withApproved<R extends Reach>(reach: R, approved: readonly ReachRequest[], effect: 'read' | 'write'): R;
function sandboxPolicyOf(reach: Reach, approved?: readonly ReachRequest[]): SandboxPolicy;
function commandOnline(reach: Reach, approved: readonly ReachRequest[]): boolean; // 沙箱里的命令该不该联网
```

各段的先后（后面的压过前面的），沙箱的生成器照这个顺序翻译：

- 读：默认可读（有 `readWithin` 时默认拒，只放它列的根与命令运行少不了的系统目录、工具链目录，后者由生成器另放、不在策略里列）→ `readDeny` 拒。拒的是读内容与列目录，属性照旧看得到（按位置换上替身的沙箱，文件看得到大小、改动时间与执行位，目录里面的不一定看得到）：列它的上级（`ls -la`）要查它的属性，查不到就报错退出；
- 写：默认拒 → `write` 放 → `writeDeny` 拒；
- 最后 `alwaysDeny` 读写一律拒，前面放的（含生成器另放的系统目录）都放不回。

当场拦不住新建的沙箱（如 Linux 与 Windows 上的），受保护的位置命令新建得出，跑着时读写得了自己建的，结束后才处理，留着、问还是改名见 [plugin-sandbox-os](../plugins/plugin-sandbox-os.md)；本页别处写的沙箱里读不了、写不了，都带着这个例外。

`writeDeny` 里装着各条写成具体位置的规则的那几级（与判定里整个换掉要问的同一组位置）各是一条只中那一处的规则（`{ under: 那一级, rest: '^$' }`），拒写它就是它本身不能改名、删除、新建，里面照写；具体的几级（具体路径的上级，目录加余下一截的那个目录与它的上级）只列在 `write` 的根里、不在那条规则的例外里的，根外本来写不了。依赖包里与受保护的同名的文件（如 `node_modules/<包>/.vscode`）同样写不了：Seatbelt 对改名只核两端的路径，放行了就能在 `node_modules` 里摆好、把上级目录改名挪进项目。装带这种文件的包会怎样见 [plugin-reach](../plugins/plugin-reach.md#受保护的路径)。

只有命令在沙箱里执行的触及有沙箱策略，其余调用 `sandboxPolicyOf` 抛错。`commandOnline` 判这条命令该不该联网：命令在沙箱里跑，且触及的 `network` 为真或这条命令批过联网；只看许不许。该联网且触及的 `proxy` 给得出端口时 `network` 是 `{ proxyPort }`：出网只连得上本机这个端口上的公网代理，直连远端、连本机别的端口都拒，代理再按网络服务的规则只放行公网（见 [network 服务](../services/network.md)第 2.5 节）；不该联网或给不出代理时是 `off`。命令自己起的服务能不能监听、谁连得上由沙箱定，见 [plugin-sandbox-os](../plugins/plugin-sandbox-os.md#各系统不一样的地方)。`readWithin` 取触及的 `readRoots`，只有读限在围栏内的档位有。

### 批过的目标

`approved` 是这次调用批过的目标（凭据记下的，见下一节的 `require`）。逐项按此刻的触及再判，此刻仍要问的才算（不越过此刻的拒：「要人批时」改成直接拒绝之后批过的都不算）。批过的读、写由 `withApproved` 并进触及，批过读的不连带写，批过写的不连带读（直接读它照旧拒；沙箱按路径判，命令把批过写的挪到不受保护的位置之后，那里的读得到）：

- 批过的路径进可读的根（只有读限在围栏内的档位有）或可写的根；
- 两张受保护清单里中了它的规则，把它与它下面列为例外。批的是受保护的目录，它下面也放开；下面另有规则管的照样拒（批了 `.vscode`，里面的 `tasks.json` 有自己的规则，照样要批）；
- 按整个换掉批的（`whole`），装着它管的那一截的规则只把这一处列为例外：改得了名、删得掉它，里面受保护的照样拒。

`sandboxPolicyOf` 的读按并过批准的读算，写按并过批准的写算；凭据的 `permitted` 判的也是并过的这一份。批过联网的，按上面联网（有公网代理时）。命令本身（`exec`）与环境变量的判定不改策略。

## 凭据

```ts
const REACH_CREDENTIAL: unique symbol; // Symbol.for('@aalis/api-reach/credential')

interface ReachCredential {
  readonly [REACH_CREDENTIAL]: true;          // 不可枚举
  readonly platform: HostPlatform; // 命令跑在哪种系统上：起命令的照它选 shell、比环境变量名
  readonly exec: 'none' | 'sandbox' | 'host';
  readonly home?: string;    // 场所的主目录
  readonly sessionTmp?: string; // 本会话临时区
  readonly cwd?: string;     // 当前目录：会话记着的，没有时是主目录；相对路径接在它后面，不写输出位置的工具写进它
  readonly limits?: CommandLimits; // 命令此刻的上限；此刻的档位没有上限的没有
  readonly networkUnavailable?: string; // 沙箱里的命令此刻该联网却没有公网代理可连时的原因；别的时候没有
  at(input: string | undefined): string; // 模型给的路径取规整后的绝对路径：相对的接在 cwd 后，没给的就是 cwd
  require(                                                    // 一起判这次调用要碰的全部目标
    requests: readonly ReachRequest[],
    approve?: (judgments: readonly Judgment[], reason?: string) => Promise<Verdict>, // 工具传调用上下文的 approveFor
  ): Promise<ReachVerdict>;
  permitted(effect: 'read' | 'write', path: string, whole?: true): // 存储兜底，含这次调用批过的一次性目标；不许的交回 undefined
    Promise<{ readonly path: string; wrote(from?: string): void } | undefined>; // 判的那个真实路径，与许写的写完之后要调的
  sandboxPolicy(): SandboxPolicy;                             // 带上这次调用批过的目标（sandboxPolicyOf 的 approved）
  processEnv(mode: 'sandbox' | 'host'): Promise<Record<string, string>>;
}

type ReachVerdict = { allowed: true } | { allowed: false; message: string };
function isReachCredential(value: unknown): value is ReachCredential;
```

凭据按一次工具调用签发，只由触及插件构造；工具经触及服务签发（`forCall`）后转交给存储与沙箱，不自己拼。存储服务与沙箱用 `isReachCredential` 认凭据，不带品牌符号的对象一律当作没有凭据处理。品牌符号登记在全局符号表里，进程里装了两份本包时也认得；它只在本包与触及插件里出现（守卫 `test/architecture/reach-credential.test.ts`），凭据上的品牌不可枚举，展开或 `Object.assign` 复制出来的对象不带它。品牌防的是漏传、误传：第一方包由守卫禁止拼凭据，插件是可信代码，进程内蓄意伪造挡不住。

- `home`、`sessionTmp` 与 `cwd` 按签发时的触及与会话（`cwd` 是会话字段 `currentDir`，没有时是 `home`）；`exec`、`limits`、`require`、`permitted`、`sandboxPolicy` 与 `processEnv` 每次按会话当时的设置重算，签发之后改档立即生效（一次调用中途从命令在沙箱里跑的档位改到在宿主上跑的，`exec` 随之变；改到没有本地效果的档位，`exec` 变成 `none`、取子进程环境抛错）。签发时没有本地效果的凭据在这次调用里一直没有（不带 `home`、`sessionTmp` 与 `cwd`）：主目录与本会话临时区是签发时备的，中途升档下一次调用才生效。
- `at` 按本机的路径写法规整（去掉 `.`、`..` 与重复的分隔符），不解析链接：判定时 `require` 再取真实路径。没给的与空串是 `cwd`；签发时没有本地效果的接在根上，交判定一律拒，路径只写进回话。
- `require` 先把各路径取规整后的真实路径（不存在的按它之后会落在的地方取；整个换掉的取上级的真实路径接上最后一段，最后一段是链接时不跟随，判的是链接本身，与存储移动、删除的是同一个路径），再一起判：有拒的回第一个拒的话，不交守卫。给了 `approve` 的，各项换成判定（[api-authority](api-authority.md) 的 `Judgment`）一起交给它，都是放行：`inRange` 为档位许可这一项（判定放行），要问的不在范围内、带 `ask`（这一项与原因，如「读 /x：不在这个会话可读的范围里」）；守卫准了就放行，要问的各项记作这次调用批过的目标（存储兜底与沙箱策略认它们），不准回它的原因。没给 `approve` 的（不经工具的调用方），有要问的就判不行。
- `require` 判的目标里有执行命令、此刻的档位有上限时，有拒的之后、交守卫之前量上限的 `folders`：其下普通文件实际占用的空间合计（每个文件取分到的块与大小里大的：macOS 上资源派生里的字节只算在块数里，稀疏文件的块比大小少）与其下的项数（文件、目录与别的项各算一个；不跟符号链接，`folders` 本身被换成链接的同样不跟、不计；目录不在、量的期间删掉的不计），合计的大小超过 `bytes` 或项数超过 `entries` 就停下不再往下量，判不行，回量了哪些、超的是哪一项与它的上限、先删掉用不着的；目录按句柄逐批读，读出的名字一超过 `entries` 就不再读，量的开销以项数上限为界；读不了的目录（没有权限、路径超过长度上限等）量不出，不当成空的放过：判不行，写明是哪一个，并写明用文件工具删掉它在文件夹下的第一层再执行。同时在量的项有上限，判定交回时没有还在走的量。
- `permitted` 同样先规整路径（`whole` 的同样只取上级的真实路径），按此刻的触及判，`whole` 同请求里的（整个换掉这个路径：存储的本机文件视图移动的两端与删除带它）：先把这次调用批过的目标并进触及（见「批过的目标」），放行的交回 `path`（判的那个真实路径）与 `wrote`，要问的与拒的交回 `undefined`。路径在的盘没有回话（如断开的网络盘）时抛错，消息是原因，`require` 也一样：要在一个目录里起进程的，起之前先经它判一次。要碰就按 `path` 碰：交进来的那个写法，上级可能在判的那一刻是指到别处的链接、判完又换了回来。
- `permitted` 许写的，碰完（成没成都算）调交回的 `wrote`；移成了的先调移到的那一端，带上原来在哪（移走的那一端的 `path`）。触及在许写时告诉沙箱、这时撤回：这中间起的命令，结束后也认得出那一处不是它建的（见 [sandbox 服务](../services/sandbox.md) 的 `expectWrite`）。不调的话，之后的命令建这个路径也不问。
- `require` 判不行时，`message` 写明要做什么、为什么不行，按原因写、不带档位名：要问的写明要 owner 批准；「要人批时」为直接拒绝的写明直接拒绝；没有本地效果的写明缘由（这个会话关掉了本机的读写与执行，或子会话找不到根会话）；按编号够到文件的写法写明换成真实路径；终端设备写明命令在沙箱里跑的档位读写不了。
- `processEnv`：子进程环境只从凭据来。owner 自己的一轮是 owner 的 login shell 环境（在用户主目录下取；工作区的会话在沙箱里跑的命令，另按场所的目录取，认得到项目里按目录选的工具链），别人的一轮只留找命令与用户名的几项；`host` 就是这一份；`sandbox` 在它上面去掉本实例的变量（应用名的前缀开头的，见 [api-host-paths](api-host-paths.md) 的 `envPrefix`，缺省 `AALIS_*`）、`SSH_AUTH_SOCK` 与代理变量一族（`@aalis/api-process` 的 `withoutProxyVariables`），再注入沙箱要的几项（临时目录指向本会话临时区等）；此刻这条命令的沙箱策略联网时另写上指向公网代理的代理变量（`HTTP_PROXY`、`HTTPS_PROXY`、小写的两个与 npm 的 `npm_config_proxy`、`npm_config_https_proxy`，另写让 Node 自带的 fetch 与 http 认代理变量的 `NODE_USE_ENV_PROXY=1`；命令在沙箱里有自己的回环地址的系统上另写 `NO_PROXY`）；读限在围栏内的档位在沙箱里同样不带登录环境，`HOME` 指向本会话临时区（见 [plugin-reach](../plugins/plugin-reach.md#子进程环境)）。此刻没有本地效果的抛错（取环境要等，开头与每次等完各看一次）。要哪一种由调用方给，不核对它与此刻命令在哪跑对不对得上（批准过的宿主执行要用 `host`）。
- `sandboxPolicy` 只在 `exec` 为 `sandbox` 时可取，其余抛错。
- `networkUnavailable`：按此刻的触及与这次调用批过的目标现算：沙箱里的命令该联网（`commandOnline`）而触及的 `proxy` 给不出端口时是它的原因，这时命令按断网起，起命令的把它写进回给模型的结果（[sandbox 服务](../services/sandbox.md) 的 `prepareCommand`）；不该联网、有代理或命令不在沙箱里跑时没有。

## 服务

```ts
type DirCheck = { path: string } | { refusal: TextRef }; // 能用时是真实路径；不能用时是写给人看的原因
// 场所：种类与场所键。本包按结构写、不导出这个名字，也不依赖会话管理；它与会话管理的场所（SessionPlace）同形，
// 调用方标类型用那一个，或把 placeOf 的结果直接传进来
type Place = { kind: 'window' | 'workspace'; key: string };

interface ReachService {
  forCall(call: Omit<OriginTurn, 'platform'> & { platform?: string }): Promise<ReachCredential>;
  reportEnv(sessionId: string, env: Readonly<Record<string, string>>): void;
  homeOf(place: Place): string;
  checkDir(given: string): Promise<DirCheck>;
  addDir(place: Place, given: string): Promise<DirCheck>;
  removeDir(place: Place, given: string): Promise<string | undefined>;
  boundaryOf(sessionId: string, platform: string): SessionBoundary;
  shareReadRoot(path: string): () => void;
}

const reach = defineService<ReachService>('reach');
```

- `forCall`：按一次工具调用签发凭据。`OriginTurn` 是 api-authority 的回合信息（会话、平台、发言者、这一轮的人、入站回合），与执行守卫上下文同一口径；档位与判定只用其中的会话与平台，这一轮的人只用来认这一轮是不是 owner 自己的（名单里都是 owner 的账号；子进程带不带登录环境）。入口平台缺省时按 `'unknown'` 读，与执行器交给守卫的写法相同：工具把调用上下文原样交来，读到的档位与守卫读的一致。档位没有本地效果的调用拿到 `exec` 为 `none` 的凭据，子会话找不到根会话时同样（见开头）。
- `reportEnv`：收客户端报的环境快照（在本机开的客户端订阅会话时报它所在 shell 的环境）。按根会话存在内存（子会话随根会话），新的替换旧的，根会话删除时清掉，不落盘；找不到根会话的不存。之后这棵会话树里的子进程以它为基础环境，代替 owner 的 login shell 环境，留哪些、去哪些的规则不变（见 `processEnv`）。调用方只交 owner 自己的客户端报的：它进的是 owner 那一轮的命令环境。
- `homeOf`、`addDir`、`removeDir` 收场所（种类与场所键），不收会话 id：房间的会话 id 本身拆得成窗口键，把它当场所键传进来会悄悄算出别的文件夹；收的是对象，把会话 id 这样的字符串传进来过不了类型检查；种类与键由调用方给对，对不上的照没有这个场所处理。会话所在的场所由调用方经会话管理的 `placeOf` 取（子会话随根会话）。
- `homeOf`：场所的主目录，即场所的文件夹：窗口按窗口键的三段算，默认工作区是默认工作区目录，项目工作区是登记的目录。按此刻登记的工作区现算，文件夹不保证已经建出；窗口键拆不成三段、工作区对不上任何登记着的工作区（键不对、已取消登记）时抛错，不落回默认工作区目录。签发的凭据带的 `home` 是按会话此刻的场所取的它，`addDir` 判重叠时用的主目录也是它。
- `checkDir`：判人给的一个目录能不能当项目工作区（下文第 1 到 5 条），只判不写：能用时由调用方把 `path` 记到场所上（会话管理的 `addWorkspace` 不碰文件系统、不校验）。
- `addDir`：给场所加一个附加目录：判完第 1 到 5 条再判第 6 条，都过了就把真实路径接在场所已有的附加目录后面（场所里的会话共用）。同时来的几次各自判完再写，不会记下相同或互相重叠的目录。给不出主目录或记不上（工作区没有登记）时，判过之后抛错。
- `removeDir`：去掉场所的一个附加目录。人给的写法（`~` 换成用户主目录，去掉尾斜杠与多余的分隔符）与记下的哪几条是同一个目录（`matchesRule` 两个方向都中）就去掉哪几条；没有写法对得上的，再拿它现在的真实路径找（经符号链接给出的；真实路径的取法同「目录的判法」第 2 条）。写法里有 `..` 时只按真实路径找，取不到真实路径的什么都不去掉（经链接再回上级，字面上消掉 `..` 得到的是另一个目录）。交回去掉的第一条记下的写法；没有对得上的交回 `undefined`，什么都不改，写法不收的、场所没有记录的、这个键上记录的种类与给的对不上的也一样。写法对得上的优先：照列出的写法点的是那一条，它的真实路径碰巧是另一条记下的目录时不连带去掉。记下的条目不取真实路径，照记下的写法给一定对得上：目录已从磁盘上删掉、改了大小写、挪走后原处换成链接都一样。
- 原因是文字对象，写明是哪一条、带上路径（写法不收时是收到的写法），各入口照原样显示。
- `boundaryOf`：这个会话此刻生效的档位与两项审批设置（「要人批时」「免确认」），按会话与入口平台现读，与签发凭据同一口径。执行守卫据它判免不免确认、要人批的出不出卡，并在卡没结时比较它有没有变。
- `shareReadRoot`：登记一个给命令只读的根：读限在围栏内的档位里判定与沙箱都可读、不可写（进 `sharedReadRoots`），用于插件交给命令用的文件（如技能自带的脚本）。给绝对路径，按它的真实路径算。返回撤回。
- 只读根经描述符的绑定登记（要是绝对路径，不是的当场抛错、什么都不登记），归属登记者这次激活：提供者换人自动重挂，激活关闭时撤回；同一次激活重复登记同一个只算一次，不同插件登记同一个，撤完才去掉。签发凭据时取登记的快照，签发之后才登记的不进这张凭据。

### 目录的判法

按下面的次序判，先命中的为准。前五条是 `checkDir` 判的，`addDir` 判完这五条再判第六条。清单与签发凭据用的是同一份（以具体路径为根的规则按真实路径补过），路径比较一律用 `matchesRule`（macOS 与 Windows 不分大小写）。

1. **写法**：只收绝对路径与 `~` 开头的写法（`~` 本身，或 `~` 后接路径分隔符），`~` 换成操作系统用户的主目录，只换开头：后面的 `..` 不在字面上消掉，由下一条取真实路径时按磁盘解析（经链接之后再回上级，与字面上消掉不是一回事）。相对路径与 `~名字` 拒。
2. **存在且是目录**：取真实路径（符号链接解开）；取不到（不存在、读不到）拒，真实路径不是目录拒。macOS 上同一个目录另有不经符号链接的写法，取真实路径不会换回来，这里换：内核认的 `/.nofollow` 前缀（后面接的路径与不带前缀的是同一个目录）去掉；经数据卷的写法（`/System/Volumes/Data` 打头）给出的，去掉这段前缀之后还是同一个目录、不带前缀的写法自己也是真实路径时（根目录下指到数据卷里的符号链接不算，如 `/home`）取不带前缀的写法；拿来比的用户主目录、安装集、数据目录各处与清单的根都经同一个取法。此后各条按真实路径判，交回的也是真实路径。
3. **太宽**：根目录（上级是它自己）与用户主目录本身拒。
4. **受保护**：在数据目录里拒，不看例外，也不看清单里有没有它（默认工作区、聊天窗口的文件夹、`self`、日志、临时区都算；数据目录或它布局里的目录经符号链接放到别处时，那里也算）；落在两张受保护清单里（例外照常算）拒。
5. **包住受保护的**：读写都要批的里以具体路径为根的规则（`{ path }`），有哪一条的根在这个目录里面（根不存在也算）拒；数据目录或它布局里的目录经符号链接放到别处时，那个地方在这个目录里面的同样拒。按正则写的规则（`.env*` 这类按名字的、同一部署下别的实例的数据目录）不算。macOS 上这些根按数据卷的写法（前面加 `/System/Volumes/Data`）再比一次：`/System`、`/System/Volumes/Data` 这类换不成短写法的目录装着整个数据卷，同样拒。
6. **与这个场所已有的重叠**：与场所的主目录或已有的附加目录相同，或是其中某个的上级、下级，拒。
