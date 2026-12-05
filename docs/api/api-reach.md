# api-reach — 触及契约

**包名**: `@aalis/api-reach`  
**源码**: `packages/api-reach/src/index.ts`  
**实现**: 纯函数与类型，`reach` 服务由 [`@aalis/plugin-reach`](../plugins/plugin-reach.md) 提供；凭据只由它构造

## 概述

触及回答「这一次工具调用最多能碰本机的什么」，只看会话此刻生效的档位与设置，不看这一轮是谁：谁能做由权限服务的门槛管（见 [api-authority](./api-authority.md)）。没有本地效果的档位（关闭档）一律没有；不挂在会话树上的子会话（沿父会话链往上，有一级父会话不在会话表里、或不认它是自己的子会话）判不出场所，也没有。有本地效果的，再按档位收窄。

本包有类型、纯函数与服务描述符：

- 档位与越界策略；
- `resolveReach` 解析出一份触及，`judgeReach` 判一个目标放行、问或拒；
- `protectedLists` 生成三张清单（宿主控制面、持久化与自动执行落点、拒读清单），`matchesRule` 判一个路径落不落在某条规则里；
- `sandboxPolicyOf` 按触及生成沙箱策略；
- 触及凭据 `ReachCredential` 的类型与品牌符号；
- 触及服务 `reach`：按一次工具调用签发凭据；给出场所的主目录；判人给的一个目录能不能当项目工作区，给场所增删附加目录。

文件工具、`cd`、`exec`、下载与 office 的读写经 `forCall` 取凭据（多经 [api-storage](./api-storage.md#碰本机的一次调用) 的 `localCall`），存储经本机文件视图认它（见 [api-storage](./api-storage.md#本机文件视图)），沙箱经 `sandboxPolicy` 与 `processEnv` 认它（见 [sandbox 服务](../services/sandbox.md)）。要问的目标经 `require` 的 `approve` 交给权限守卫（工具传调用上下文的 `approveFor`），没给的判不行（回「这里没有可用的审批」）。

路径一律是真实路径：符号链接已解开；目标不存在时，取最近存在的祖先的真实路径，再接上后面不存在的各段（只交祖先本身的话，新建的落点文件按名字匹配不上）。纯函数收的由调用方取好再交进来；凭据的 `require`、`allows` 收绝对路径，自己取；触及服务的 `checkDir`、`addDir`、`removeDir` 例外，收的是人给的写法。macOS 与 Windows 上比较不分大小写，Windows 上反斜杠按斜杠比较。

## 档位与越界策略

```ts
const ACCESS_TIERS = ['off', 'readonly', 'isolated', 'workspace', 'full'] as const; // 按从低到高列出
type AccessTier = (typeof ACCESS_TIERS)[number];

type TierTraits =
  | { exec: 'none' }                        // 这一档没有本地效果，别的属性都没有
  | { exec: 'host';                         // 命令在宿主上跑：宿主上的命令约束不到，
      read: 'all'; write: 'all' }           //   读与不问就能写的范围只能是全机
  | { exec: 'sandbox';                      // 命令在沙箱里跑
      read: 'fence' | 'all';                // 可读：只有围栏、仓库的 git 目录与本会话临时区，或全机（减拒读清单）
      write: 'tmp' | 'fence';               // 不问就能写：本会话临时区、围栏；没有全机（沙箱里的命令写不了全机）
      network: 'on' | 'off' | 'never';      // 命令联网，只有这一种有
      limited: boolean };                   // 命令受上限（CommandLimits），只有这一种有
const TIER_TRAITS: Readonly<Record<AccessTier, TierTraits>>;
function tierWithin(narrow: AccessTier, wide: AccessTier): boolean; // narrow 的每一项都不比 wide 宽
function confirmsIn(tier: AccessTier): boolean; // 这一档里声明了要确认的操作还问不问 owner：命令在宿主上跑的不问

type BoundaryPolicy = 'ask' | 'deny';
type CommandNetwork = 'tier' | 'on' | 'off'; // 命令联网的设置：按档位、开、关
```

五档的先后只是列出的次序，排在前面的不一定更窄。一档比另一档窄不窄看属性，`tierWithin(narrow, wide)` 逐项比：命令在哪跑（没有、沙箱、宿主）、可读（围栏、全机）、不问就能写（临时区、围栏、全机）、联网（恒为关、默认关、默认开；命令在宿主上跑的档位联网不归触及管，比这三种都宽）；没有本地效果的一档什么都不许，四项都最窄。每一项都不比 `wide` 宽才算，这时它不问就放行的，`wide` 在同样的设置下也不问就放行。照现在的属性表：全权之内五档都在；工作区之内是工作区、隔离、只读、关闭；隔离之内是隔离与关闭，只读之内是只读与关闭（只读档读得到全机而隔离档读不到，隔离档不问就能写围栏而只读档不能）；关闭之内只有自己。属性表与它的每一项都冻结，表没有原型（按不是档位名的字符串取不到东西，解析时抛错）。判定、沙箱策略与凭据只读档位的属性，不比较档位名。参考实现里这三项是按会话的设置，默认工作区档、越界要问、命令联网按档位（见 [plugin-reach](../plugins/plugin-reach.md)）。

| 档位 | 命令在哪跑 | 读 | 不问就能写 | 命令联网 |
|---|---|---|---|---|
| 关闭 `off` | 没有本地效果 | | | |
| 只读 `readonly` | 沙箱 | 全机减拒读清单 | 本会话临时区 | 关（`off`），设置可以开 |
| 隔离 `isolated` | 沙箱 | 围栏、仓库的 git 目录、本会话临时区，减拒读清单 | 围栏、仓库的 git 目录、本会话临时区 | 恒为关（`never`），单条命令仍可申请 |
| 工作区 `workspace` | 沙箱 | 全机减拒读清单 | 围栏、仓库的 git 目录、本会话临时区 | 开（`on`），设置可以关 |
| 全权 `full` | 宿主 | 全机 | 全机 | 没有这一项 |

- 围栏是场所的主目录、附加可写目录与本会话树建的 worktree。
- 三样保护（写宿主控制面、读拒读清单里的东西、写落点）在命令进沙箱的三档里不论在不在围栏内都要问，全权档不拦；沙箱里的命令写不了宿主控制面与落点、读不到拒读清单（见「沙箱策略」）；在宿主上执行的命令（全权档的，以及批准过的宿主执行）约束不到。
- 越界策略为 `deny` 时，要问的直接拒。
- 命令受上限的只有隔离档（属性 `limited`，见下文「命令的上限」）。
- 执行守卫同样按这两项判：越界策略为 `deny` 时，门槛不够或要确认的工具调用直接拒、不出审批卡；声明了要确认的操作在命令在宿主上跑的档位（全权）不问 owner（`confirmsIn`，按属性判），门槛照旧。

## 解析与判定

```ts
interface ReachInput {
  tier: AccessTier;                     // 这个会话生效的档位、越界策略与命令联网的设置
  onBoundary: BoundaryPolicy;
  commandNetwork: CommandNetwork;
  place: { home: string };              // 主目录：场所的文件夹
  extraRoots: readonly string[];        // 会话所在场所的附加可写目录
  worktrees: readonly string[];         // 本会话树建的 worktree
  gitDirs: readonly string[];           // 主目录、附加目录与 worktree 所在仓库的 git 目录（common dir）
  sessionTmp: string;                   // 本会话临时区
  localPorts: readonly number[];        // 沙箱里拒连的本机端口
  sharedReadRoots: readonly string[];   // 插件登记的只读根：读限在围栏内的档位可读，不可写
  limits: CommandLimits;                // 命令的上限：属性 limited 的档位用它
  lists: ProtectedLists;
}

interface CommandLimits {
  seconds: number;                      // 一条命令从起到停最多多少秒，转到后台的接着算
  cpuSeconds: number;                   // 每个进程最多用多少秒 CPU
  bytes: number;                        // folders 合计最多多少字节，单个文件也不超过它
  folders: readonly string[];           // 量大小的目录：宿主给这个会话建的可写处
}

function resolveReach(input: ReachInput): Reach;   // NO_LOCAL_EFFECT（{ exec: 'none' }）或 LocalReach
function judgeReach(reach: Reach, request: ReachRequest): ReachDecision;
```

**上限**：档位有本地效果（属性的 `exec` 不是 `none`）时有本地效果，`exec` 照属性为 `sandbox` 或 `host`。没有本地效果的一档解析成冻结的 `NO_LOCAL_EFFECT`（`{ exec: 'none' }`），读写执行联网一律拒（`no-local-effect`），不可申请。

**有本地效果的触及**（`LocalReach`）带这一档的属性 `traits`；围栏 `workRoots`（写不限在围栏内的档位为空）；不问就能写的根 `writable`；读限在围栏内的档位可读的根 `readRoots`（围栏、仓库的 git 目录、本会话临时区与 `sharedReadRoots`；其余档位没有这一项）；不另申请时命令联不联网 `commandNetwork`（属性的 `network` 是 `on`、`off` 时按设置，设置取 `tier` 时照属性；是 `never` 或没有时为假）；属性 `limited` 的档位带命令的上限 `limits`（输入的原样）。判定与沙箱策略的分支只看属性，各根的列表与联网那一项是 `resolveReach` 解析好的数据。

**这份触及的落点**：`LocalReach.lists` 是输入的三张清单，落点另按 `gitDirs` 补上两类：git 目录不一定叫 `.git`（裸仓库加 worktree、`--separate-git-dir`），每个 git 目录本身与它里面的落点（见下文「三张清单」的 git 一条）照样拦；把目录伪装成裸仓库少不了的 `HEAD` 是落点，`.git` 与这些 git 目录里的除外。

**要判的目标**：

```ts
type ReachRequest =
  | { effect: 'read' | 'write'; path: string; whole?: true } // whole：整个换掉这个路径（改名、删除、移走的两端），只对写有意义
  | { effect: 'write'; workflow: string }            // 一份编排定义，按 id
  | { effect: 'read'; env: true }                    // 读本进程的环境变量
  | { effect: 'exec'; host: boolean }                // host：要在沙箱外执行
  | { effect: 'network' };                            // 命令要联网
```

**判定**：放行；问（带原因）；拒（带规则）。

```ts
type ReachAskReason =
  | { kind: 'boundary'; target: 'read-path' | 'write-path' | 'host-exec' | 'network' } // 越界
  | { kind: 'control-plane' | 'deny-read' | 'landing' };              // 三样保护

type ReachDecision =
  | { verdict: 'allow' }
  | { verdict: 'ask'; reason: ReachAskReason }
  | { verdict: 'deny'; rule: 'no-local-effect' | 'by-id-path' }      // 没有本地效果，或按编号够到文件的写法；不可申请
  | { verdict: 'deny'; rule: 'boundary-policy'; reason: ReachAskReason }; // 越界策略为拒
```

各条怎么判：没有本地效果的一律拒；命令在宿主上跑的档位（全权）一律放行，三样保护也不拦。命令在沙箱里跑的档位：

- macOS 上按卷与文件编号够到文件的两种写法（`/.vol`、`/.resolve` 下的路径）取不到真实路径、判不出是哪个路径，读写一律拒（`by-id-path`）。
- 写一个路径依次看：宿主控制面（问，`control-plane`；整个换掉一个路径时，它是宿主控制面某条以具体路径为根的规则的根本身或上级的同样算：换掉上级就换掉了里面受保护的那一条，不用写它本身）→ 拒读清单，本会话临时区除外（问，`deny-read`，与读同样）→ 落点（问，`landing`）→ 在不问就能写的根里放行 → 其余为范围外写（`write-path`）。
- 读：本会话临时区总读得到；拒读清单要问（`deny-read`）；属性写着读限在围栏内（`read: 'fence'`）的，路径不在 `readRoots` 里要问（`read-path`；没有 `readRoots` 按一个根都没有算）；其余放行。
- 执行：申请在宿主上执行的要问（`host-exec`）；其余放行。
- 联网：`commandNetwork` 为假时要问（`network`），其余放行。
- 写编排定义（不在围栏里）：读得到全机、不问就能写围栏的档位放行；其余当范围外写。
- 读环境变量（里面有密钥）：与读拒读清单里的同样问（`deny-read`）。

## 三张清单

```ts
type PathMatcher =
  | { path: string }                 // 这个路径与它下面的全部
  | { pattern: string }              // 对整条路径的正则
  | { under: string; rest: string }; // 只看 under 这个目录与它下面的；rest 是对去掉 under 之后余下那一截的正则
type PathRule = PathMatcher & { except?: readonly PathMatcher[] };

// 数据目录布局：宿主给的，加上存储定的几处位置
type ReachPaths = HostPaths & {
  state: string;
  cache: string;
  tmp: string;
  workspace: string;
  places: string;
  self: string;
  attachments: string; // 会话收发与产生的附件
};

function protectedLists(input: {
  paths: ReachPaths;
  userHome: string;
  platform: NodeJS.Platform;
  form: 'source' | 'npm';
  codeDirs: readonly string[];
  entry?: string;
}): ProtectedLists;
function withRealRoots(lists: ProtectedLists, realOf: (path: string) => string | undefined): ProtectedLists;
function matchesRule(rule: PathRule, path: string, platform: NodeJS.Platform): boolean;
```

`form` 是安装集的形态：源码形态下有 `packages/`，npm 形态是 create-aalis 生成的项目（数据目录在安装集里）。`codeDirs` 是安装集以外、守护进程加载了代码或会去找代码的目录（如经链接装进来的插件、按 Node 的规则往上找包的各级 `node_modules`）。`entry` 是守护进程的入口文件（启动脚本的真实路径），取不到时不给。正则只用锚点、字符类、分组与选择、量词，沙箱的生成器要能翻译。要锚在某个目录上的正则用 `under` 加 `rest` 给（`rest` 以 `^` 开头；余下那一截在目录本身是空串，否则以斜杠开头），不把路径拼进 `pattern`：目录才能按真实路径补。

`withRealRoots` 按真实路径补上链接出去的根，路径上有符号链接、`realOf` 给出的真实路径与写法不同的才补：以具体路径为根的规则（`{ path }`）按真实路径再加一份同样的规则，根下的例外随根挪过去；按正则写的规则，例外里以具体路径给的再加一项真实路径（正则按真实路径也中的时候，例外才对得上），只看某个目录下面的（`under`）另按那个目录的真实路径再加一份。真实路径要碰文件系统，由调用方在激活时取好（触及插件；还不存在的，取最近存在的上级的真实路径、接上余下各段，上级或它自己是断掉的链接时顺着指向处取；取不到的不给），之后链接改指向不跟踪。主配置、`secrets.yaml` 与布局里的 `state`、`logs`、`cache`、`run`、`attachments` 在宿主控制面里各单列一条，`secrets.yaml` 与 `state`、`cache`、`run`、`tmp`、`attachments` 在拒读清单里各单列一条，为的是它们链接到别处时能以它们为根补上。

**宿主控制面**（`control`，写它要问）：

- 数据目录下除默认工作区（`workspace`）、聊天窗口的文件夹（`places`）、临时区（`tmp`）与 `self/`（归落点）以外的全部：插件状态、主配置、`secrets.yaml`、日志、`run`、`cache`、会话附件（`attachments`）；
- 守护进程加载的代码：安装集的 `node_modules`、`dist`，源码形态下各包的 `dist` 与 `node_modules`，以及 `codeDirs`。源码本身不在内；
- npm 形态下另有守护进程的入口文件（`entry`）与安装集的 `package.json`（插件发现读它的依赖）。源码形态下它们是在改的源码，不在内。

**持久化与自动执行落点**（`landing`）：

- 数据目录的 `self/` 整个（目录本身也算）：人设、技能等存下来就会自己生效的内容，以及 `self/plugins/` 里她写的插件（宿主当代码装载；在里面建指向外面的符号链接同样是写这里，链到外面的包宿主不装）。写它按落点判；
- git：`.git` 本身（目录形式的，与子模块工作树里文件形式的），它里面的 `hooks/**`、`config`、`config.worktree`、`commondir`（git 把它指向的目录当共用目录，配置与钩子都从那里取）、整棵 `modules/**`（子模块的名字可以带斜杠、可以嵌套，按目录名列不全），`worktrees` 与 `worktrees/<名>` 这两级目录本身及其下的 `config.worktree`、`commondir`。代价是沙箱里的 `git worktree add`、`git worktree prune` 与子模块的拉取、检出写不了这些地方，要宿主执行。伪装裸仓库的 `HEAD` 与不叫 `.git` 的 git 目录由触及按它的 git 目录补上（见上文「这份触及的落点」）；
- shell 与登录：各 shell 的 rc 与 profile 文件、`~/.config/fish`、`~/.ssh`、`~/.gitconfig`、`~/.config/git`；macOS 的 `~/Library/LaunchAgents`，Linux 的 `~/.config/systemd/user` 与 `~/.config/autostart`；
- 项目里会被工具自动执行的配置：`.envrc`、`.vscode/tasks.json`、`.vscode/settings.json`、`*.code-workspace`、`.husky/**`、`.pre-commit-config.yaml`，以及其他代理与编辑器的可执行配置（`.claude/settings.json`、`.claude/settings.local.json`、`.mcp.json`、`.cursor/` 下的 `hooks.json` 等五个、`.codex/` 下的 `config.toml`、`rules/` 与 hooks）；
- 项目指令 `AALIS.md`、`AGENTS.md` 与项目级 `.aalis/`（实例数据目录自己叫 `.aalis` 时不算，但它里面再出现的，如默认工作区里项目的 `.aalis/`，照样算）；
- 装着上面这些的目录本身：`.vscode`、`.claude`、`.cursor`、`.codex`，用户主目录下的 `~/.config`（Linux 另有 `~/.config/systemd`，macOS 另有 `~/Library`）。改名只核源与目标两条路径，不核被搬动目录里的子孙；先在别处摆好整棵子树再改名到位，目标就是这些目录之一，照样拦下。

**拒读清单**（`denyRead`）：

- 数据目录下除默认工作区（`workspace/`）、聊天窗口的文件夹（`places/`）与 `self/` 三个目录整个、日志与主配置以外的全部，包括别的会话的临时区；本会话临时区由触及按会话放回；
- 同一部署下其他实例的数据目录（部署目录下的 `data/` 与 `data-*/` 中本实例以外的；用 `--data` 放在别处的实例与别的部署目录里的实例覆盖不到）；
- 凭据文件：`~/.ssh`、`~/.aws`、`~/.config/gh`、`~/.gnupg`、`~/.npmrc`、`~/.netrc`、`~/.git-credentials`、`~/.docker/config.json`、`~/.kube/config`，macOS 的 `~/Library/Keychains`；
- 任何目录下的 `.env*`（名为 `.env*` 的目录整棵都算），豁免 `.env.example`、`.env.sample`、`.env.template`；默认工作区等放行的地方里的 `.env*` 照样拒读；
- macOS 与 Linux 常见浏览器的配置与数据目录（macOS 上 Edge 的 Beta、Dev、Canary 各有独立目录，Linux 含 Snap 与 Flatpak 装的）。

用户主目录是根目录（容器里没有 passwd 条目的用户，HOME 常是 `/`）时照样生成 `/.ssh` 这类路径。

写拒读清单里的路径与读它同样要问（本会话临时区除外）：项目里的 `.env` 在围栏里也一样，沙箱里的命令同样写不了。

## 沙箱策略

```ts
interface SandboxPolicy {
  readWithin?: readonly string[];       // 有这一项时读默认拒、只放它列的根（系统目录与工具链目录由生成器另放）；没有时默认可读
  readDeny: readonly PathRule[];        // 拒读清单
  readAllow: readonly PathRule[];       // 拒读之后放回：本会话临时区，与这条命令批过的拒读清单里的确切路径
  write: readonly string[];             // 可写的根，含这条命令批过的范围外写
  writeDeny: readonly PathRule[];       // 落点与拒读清单拒写（本会话临时区不算在拒读清单里）
  writeExceptions: readonly PathRule[]; // 拒写之后放回：锚定在可写范围各根下的 node_modules
  controlDeny: readonly PathRule[];     // 宿主控制面拒写，排在上面各段之后
  writeAllow: readonly PathRule[];      // 最后放回：这条命令批过的落点、拒读清单与宿主控制面里的写，只放那一个确切路径
  network: 'off' | 'on';                // on：IP 出网，减去 localPorts
  localPorts: readonly number[];
  unixSockets: readonly string[];       // 可连的 unix socket 所在目录：可写范围与本会话临时区
}

function sandboxPolicyOf(reach: Reach, approved?: readonly ReachRequest[]): SandboxPolicy;
```

各段的先后（后面的压过前面的），沙箱的生成器照这个顺序翻译：

- 读：默认可读（有 `readWithin` 时默认拒，只放它列的根与命令运行少不了的系统目录、工具链目录，后者由生成器另放、不在策略里列）→ `readDeny` 拒 → `readAllow` 放回；
- 写：默认拒 → `write` 放 → `writeDeny` 拒 → `writeExceptions` 放回 → `controlDeny` 拒 → `writeAllow` 放回。

只有命令在沙箱里执行的触及有沙箱策略，其余调用 `sandboxPolicyOf` 抛错。`network` 是「这条命令批过联网，或触及的 `commandNetwork`」；`readWithin` 取触及的 `readRoots`，只有读限在围栏内的档位有。

`approved` 是这条命令批过的目标（凭据记下的，见下一节的 `require`）。逐项按此刻的触及再判，此刻仍要问的才放（与凭据认批过的一次性目标同一条：不越过此刻的拒，越界策略改成拒之后批过的都不算），按要问的原因放：

- 范围外读、范围外写的路径：并进可读的根（`readWithin`，只有读限在围栏内的档位有）、可写的根，其下要按别的原因问的（落点、拒读清单、宿主控制面）照样拒；
- 拒读清单里的读：在 `readAllow` 里只放那一个确切路径；
- 落点、拒读清单、宿主控制面里的写：在 `writeAllow` 里只放那一个确切路径，排在宿主控制面拒写之后（判定先认宿主控制面，按落点或拒读清单批过的路径不在宿主控制面里，放在最后与放在 `writeExceptions` 结果相同）；
- 联网：开网。

命令本身（`exec`）、环境变量与编排定义的判定不改策略。

## 凭据

```ts
const REACH_CREDENTIAL: unique symbol; // Symbol.for('@aalis/api-reach/credential')

interface ReachCredential {
  readonly [REACH_CREDENTIAL]: true;          // 不可枚举
  readonly exec: 'none' | 'sandbox' | 'host';
  readonly home?: string;    // 场所的主目录
  readonly sessionTmp?: string; // 本会话临时区
  readonly cwd?: string;     // 当前目录：会话记着的，没有时是主目录；相对路径接在它后面，不写输出位置的工具写进它
  readonly limits?: CommandLimits; // 命令此刻的上限；此刻的档位没有上限的没有
  at(input: string | undefined): string; // 模型给的路径取规整后的绝对路径：相对的接在 cwd 后，没给的就是 cwd
  require(                                                    // 一起判这次调用要碰的全部目标
    requests: readonly ReachRequest[],
    approve?: (judgments: readonly Judgment[]) => Promise<Verdict>, // 工具传调用上下文的 approveFor
  ): Promise<ReachVerdict>;
  allows(effect: 'read' | 'write', path: string, whole?: true): Promise<boolean>; // 存储兜底，含这次调用批过的一次性目标
  sandboxPolicy(): SandboxPolicy;                             // 带上这次调用批过的目标（sandboxPolicyOf 的 approved）
  processEnv(mode: 'sandbox' | 'host'): Promise<Record<string, string>>;
}

type ReachVerdict = { allowed: true } | { allowed: false; message: string };
function isReachCredential(value: unknown): value is ReachCredential;
```

凭据按一次工具调用签发，只由触及插件构造；工具经触及服务签发（`forCall`）后转交给存储与沙箱，不自己拼。存储服务与沙箱用 `isReachCredential` 认凭据，不带品牌符号的对象一律当作没有凭据处理。品牌符号登记在全局符号表里，进程里装了两份本包时也认得；它只在本包与触及插件里出现（守卫 `test/architecture/reach-credential.test.ts`），凭据上的品牌不可枚举，展开或 `Object.assign` 复制出来的对象不带它。品牌防的是漏传、误传：第一方包由守卫禁止拼凭据，插件是可信代码，进程内蓄意伪造挡不住。

- `home`、`sessionTmp` 与 `cwd` 按签发时的触及与会话（`cwd` 是会话字段 `currentDir`，没有时是 `home`）；`exec`、`limits`、`require`、`allows`、`sandboxPolicy` 与 `processEnv` 每次按会话当时的设置重算，签发之后改档立即生效（一次调用中途从命令在沙箱里跑的档位改到在宿主上跑的，`exec` 随之变；改到没有本地效果的档位，`exec` 变成 `none`、取子进程环境抛错）。签发时没有本地效果的凭据在这次调用里一直没有（不带 `home`、`sessionTmp` 与 `cwd`）：主目录与本会话临时区是签发时备的，中途升档下一次调用才生效。
- `at` 按本机的路径写法规整（去掉 `.`、`..` 与重复的分隔符），不解析链接：判定时 `require` 再取真实路径。没给的与空串是 `cwd`；签发时没有本地效果的接在根上，交判定一律拒，路径只写进回话。
- `require` 先把各路径取规整后的真实路径（不存在的按它之后会落在的地方取），再一起判：有拒的回第一个拒的话，不交守卫。给了 `approve` 的，各项换成判定（[api-authority](api-authority.md) 的 `Judgment`）一起交给它，都是放行：`inRange` 为在围栏内（档位读写都限在围栏内，读的在可读的根里、写的在不问就能写的根里；命令在这种沙箱里跑、不出沙箱；联网、编排定义与环境变量不算），要问的带 `ask`（这一项与原因，如「读 /x：不在这个会话可读的范围里」）；守卫准了就放行，要问的各项记作这次调用批过的目标（存储兜底与沙箱策略认它们），不准回它的原因。没给 `approve` 的（不经工具的调用方），有要问的就判不行。
- `require` 判的目标里有执行命令、此刻的档位有上限时，有拒的之后、交守卫之前量上限的 `folders`：其下普通文件的大小合计（不跟符号链接；目录不在、量的期间删掉的不计），超过 `bytes` 时判不行，回量了哪些、已用与上限、先删掉用不着的文件；读不了的目录（没有权限等）量不出，判不行并写明是哪一个。
- `allows` 同样先规整路径，按此刻的触及判，`whole` 同请求里的（整个换掉这个路径：存储的本机文件视图移动的两端与删除带它）：放行的认；要问的，是这次调用批过的那一个路径时认，批过读的路径下面只是范围外读的也认（落进拒读清单等要按别的原因问的不认）；拒的不认。
- `require` 判不行时，`message` 写明要做什么、为什么不行，按原因写、不带档位名：要问的写明要 owner 批准；越界策略为拒的写明直接拒绝；没有本地效果的写明缘由（这个会话关掉了本机的读写与执行，或子会话找不到根会话）；按编号够到文件的写法写明换成真实路径。
- `processEnv`：子进程环境只从凭据来。owner 自己的一轮是 owner 的 login shell 环境，别人的一轮只留找命令与用户名的几项；`host` 就是这一份；`sandbox` 在它上面去掉本实例的变量（应用名的前缀开头的，见 [api-host-paths](api-host-paths.md) 的 `envPrefix`，缺省 `AALIS_*`）与 `SSH_AUTH_SOCK`，再注入沙箱要的几项（临时目录指向本会话临时区等）；读限在围栏内的档位在沙箱里同样不带登录环境，`HOME` 指向本会话临时区（见 [plugin-reach](../plugins/plugin-reach.md#子进程环境)）。此刻没有本地效果的抛错（取环境要等，开头与每次等完各看一次）。要哪一种由调用方给，不核对它与此刻命令在哪跑对不对得上（批准过的宿主执行要用 `host`）：等的期间会话的设置可能变了，执行之前按此刻的 `exec` 与 `require` 再判。
- `sandboxPolicy` 只在 `exec` 为 `sandbox` 时可取，其余抛错。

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
  boundaryOf(sessionId: string, platform: string): { tier: AccessTier; onBoundary: BoundaryPolicy };
  guardLocalPort(port: number): () => void;
  shareReadRoot(path: string): () => void;
}

const reach = defineService<ReachService>('reach');

function loopbackPort(url: string, fallback?: number): number | undefined;
```

- `forCall`：按一次工具调用签发凭据。`OriginTurn` 是 api-authority 的回合信息（会话、平台、发言者、这一轮的人、入站回合），与执行守卫上下文同一口径；档位与判定只用其中的会话与平台，这一轮的人只用来认这一轮是不是 owner 自己的（名单里都是 owner 的账号；子进程带不带登录环境）。入口平台缺省时按 `'unknown'` 读，与执行器交给守卫的写法相同：工具把调用上下文原样交来，读到的档位与守卫读的一致。档位没有本地效果的调用拿到 `exec` 为 `none` 的凭据，子会话不挂在会话树上时同样（见开头）。
- `reportEnv`：收客户端报的环境快照（在本机开的客户端订阅会话时报它所在 shell 的环境）。按根会话存在内存（子会话随根会话），新的替换旧的，根会话删除时清掉，不落盘；找不到根会话的不存。之后这棵会话树里的子进程以它为基础环境，代替 owner 的 login shell 环境，留哪些、去哪些的规则不变（见 `processEnv`）。调用方只交 owner 自己的客户端报的：它进的是 owner 那一轮的命令环境。
- `homeOf`、`addDir`、`removeDir` 收场所（种类与场所键），不收会话 id：房间的会话 id 本身拆得成窗口键，把它当场所键传进来会悄悄算出别的文件夹；收的是对象，把会话 id 这样的字符串传进来过不了类型检查；种类与键由调用方给对，对不上的照没有这个场所处理。会话所在的场所由调用方经会话管理的 `placeOf` 取（子会话随根会话）。
- `homeOf`：场所的主目录，即场所的文件夹：窗口按窗口键的三段算，默认工作区是默认工作区目录，项目工作区是登记的目录。按此刻登记的工作区现算，文件夹不保证已经建出；窗口键拆不成三段、工作区对不上任何登记着的工作区（键不对、已取消登记）时抛错，不落回默认工作区目录。签发的凭据带的 `home` 是按会话此刻的场所取的它，`addDir` 判重叠时用的主目录也是它。
- `checkDir`：判人给的一个目录能不能当项目工作区（下文第 1 到 5 条），只判不写：能用时由调用方把 `path` 记到场所上（会话管理的 `addWorkspace` 不碰文件系统、不校验）。
- `addDir`：给场所加一个附加目录：判完第 1 到 5 条再判第 6 条，都过了就把真实路径接在场所已有的附加目录后面（场所里的会话共用）。同时来的几次各自判完再写，不会记下相同或互相重叠的目录。给不出主目录或记不上（工作区没有登记）时，判过之后抛错。
- `removeDir`：去掉场所的一个附加目录。人给的写法（`~` 换成用户主目录，去掉尾斜杠与多余的分隔符）与记下的哪几条是同一个目录（`matchesRule` 两个方向都中）就去掉哪几条；没有写法对得上的，再拿它现在的真实路径找（经符号链接给出的；真实路径的取法同「目录的判法」第 2 条）。写法里有 `..` 时只按真实路径找，取不到真实路径的什么都不去掉（经链接再回上级，字面上消掉 `..` 得到的是另一个目录）。交回去掉的第一条记下的写法；没有对得上的交回 `undefined`，什么都不改，写法不收的、场所没有记录的、这个键上记录的种类与给的对不上的也一样。写法对得上的优先：照列出的写法点的是那一条，它的真实路径碰巧是另一条记下的目录时不连带去掉。记下的条目不取真实路径，照记下的写法给一定对得上：目录已从磁盘上删掉、改了大小写、挪走后原处换成链接都一样。
- 原因是文字对象，写明是哪一条、带上路径（写法不收时是收到的写法），各入口照原样显示。
- `boundaryOf`：这个会话此刻生效的档位与越界策略，按会话与入口平台现读，与签发凭据同一口径。执行守卫据它判确认问不问、要人批的出不出卡，并在卡没结时比较它有没有变。
- `guardLocalPort`：登记一个本机端口，命令在沙箱里时拒连它（进沙箱策略的 `localPorts`）。登记的是 Aalis 的插件自己开的服务端口，与替这个实例存数据或持有凭据的本机服务（数据库、模型服务、聊天平台的连接端等）的端口；给命令共用的出口代理不登记。返回撤回。
- `shareReadRoot`：登记一个给命令只读的根：读限在围栏内的档位里判定与沙箱都可读、不可写（进 `sharedReadRoots`），用于插件交给命令用的文件（如技能自带的脚本）。给绝对路径，按它的真实路径算。返回撤回。
- 两种登记经描述符的绑定登记（端口要是 1 到 65535 的整数、根要是绝对路径，不是的当场抛错、什么都不登记），归属登记者这次激活：提供者换人自动重挂，激活关闭时撤回；同一次激活重复登记同一个只算一次，不同插件登记同一个，撤完才去掉。签发凭据时取登记的快照，签发之后才登记的不进这张凭据。
- `loopbackPort`：插件连的地址是本机回环时交回它的端口，给 `guardLocalPort` 用：主机是 `localhost`、以 `.localhost` 结尾、`127.0.0.0/8`、`::1` 与映射成 IPv6 的 `127.x`，或 `0.0.0.0` 与 `::`。只看字面，不解析域名；网址没写端口时取 `fallback`，没给再取 http、https、ws、wss 的缺省端口；解析不了、不是回环或定不出端口的没有。

### 目录的判法

按下面的次序判，先命中的为准。前五条是 `checkDir` 判的，`addDir` 判完这五条再判第六条。清单与签发凭据用的是同一份（以具体路径为根的规则按真实路径补过），路径比较一律用 `matchesRule`（macOS 与 Windows 不分大小写）。

1. **写法**：只收绝对路径与 `~` 开头的写法（`~` 本身，或 `~` 后接路径分隔符），`~` 换成操作系统用户的主目录，只换开头：后面的 `..` 不在字面上消掉，由下一条取真实路径时按磁盘解析（经链接之后再回上级，与字面上消掉不是一回事）。相对路径与 `~名字` 拒。
2. **存在且是目录**：取真实路径（符号链接解开）；取不到（不存在、读不到）拒，真实路径不是目录拒。macOS 上同一个目录另有不经符号链接的写法，取真实路径不会换回来，这里换：内核认的 `/.nofollow` 前缀（后面接的路径与不带前缀的是同一个目录）去掉；经数据卷的写法（`/System/Volumes/Data` 打头）给出的，去掉这段前缀之后还是同一个目录、不带前缀的写法自己也是真实路径时（根目录下指到数据卷里的符号链接不算，如 `/home`）取不带前缀的写法；拿来比的用户主目录、安装集、数据目录各处与清单的根都经同一个取法。此后各条按真实路径判，交回的也是真实路径。
3. **太宽**：根目录（上级是它自己）与用户主目录本身拒。
4. **受保护**：在数据目录里拒，不看例外（默认工作区、聊天窗口的文件夹、`self`、日志、临时区都算；数据目录或它布局里的目录经符号链接放到别处时，那里也算）；落在宿主控制面或拒读清单里（例外照常算）拒。
5. **包住受保护的**：拒读清单里以具体路径为根的规则（`{ path }`），有哪一条的根在这个目录里面（根不存在也算）拒；数据目录或它布局里的目录经符号链接放到别处时，那个地方在这个目录里面的同样拒。按正则写的规则（`.env*` 这类按名字的、同一部署下别的实例的数据目录）不算。macOS 上这些根按数据卷的写法（前面加 `/System/Volumes/Data`）再比一次：`/System`、`/System/Volumes/Data` 这类换不成短写法的目录装着整个数据卷，同样拒。
6. **与这个场所已有的重叠**：与场所的主目录、已有的附加目录或场所里各根会话的 worktree（子会话里建的记在根会话上）相同，或是其中某个的上级、下级，拒。附加目录是场所里的会话共用的，所以 worktree 看场所里全部根会话的。
