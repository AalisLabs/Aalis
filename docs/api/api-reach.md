# api-reach — 触及契约

**包名**: `@aalis/api-reach`  
**源码**: `packages/api-reach/src/index.ts`  
**实现**: 纯函数与类型，`reach` 服务由 [`@aalis/plugin-reach`](../plugins/plugin-reach.md) 提供；凭据只由它构造

## 概述

触及回答「这一次工具调用最多能碰本机的什么」。先按这一轮的主体（权限服务的 `principalOf`，见 [api-authority](./api-authority.md)）定上限：主体是 owner 的调用有本地效果（人亲手的一轮、这次调用的授权身份是 owner；续做与子任务的类别随发起它的那一轮，主体按这次调用的授权身份），不看会话的受众，owner 在群里亲手发起的一轮也一样；主体是 other 的一律没有。不挂在会话树上的子会话（沿父会话链往上，有一级父会话不在会话表里、或不认它是自己的子会话）判不出场所，也没有。有本地效果的，再按档位收窄。

本包有类型、纯函数与服务描述符：

- 档位与越界策略；
- `resolveReach` 解析出一份触及，`judgeReach` 判一个目标放行、问或拒；
- `protectedLists` 生成三张清单（宿主控制面、持久化与自动执行落点、拒读清单），`matchesRule` 判一个路径落不落在某条规则里；
- `sandboxPolicyOf` 按触及生成沙箱策略；
- 触及凭据 `ReachCredential` 的类型与品牌符号；
- 触及服务 `reach`：按一次工具调用签发凭据；给出会话的主目录；判人给的一个目录能不能当项目工作区，给会话增删附加目录。

工具、存储、沙箱与审批还没有接入凭据：现有工具不取凭据，存储与沙箱不认它，`require` 遇到要问的目标一律判不行（回「这里没有可用的审批」）；装上触及插件不改变现有工具的行为。下文写到这些接线的地方，是接入时遵守的约定。

路径一律是真实路径：符号链接已解开；目标不存在时，取最近存在的祖先的真实路径，再接上后面不存在的各段（只交祖先本身的话，新建的落点文件按名字匹配不上）。由调用方取好再交进来；触及服务的 `checkDir`、`addDir`、`removeDir` 例外，收的是人给的写法。macOS 与 Windows 上比较不分大小写，Windows 上反斜杠按斜杠比较。

## 档位与越界策略

```ts
const ACCESS_TIERS = ['readonly', 'confirm', 'workspace', 'full'] as const; // 从低到高
type AccessTier = (typeof ACCESS_TIERS)[number];
type BoundaryPolicy = 'ask' | 'deny';
```

参考实现的档位固定为工作区档、越界要问。

有本地效果的一轮：

| 档位 | 读 | 不问就能写 | 执行 | 联网 | 要问的 |
|---|---|---|---|---|---|
| 只读 `readonly` | 全机减拒读清单 | 本会话临时区 | 沙箱内 | 问 | 其余写入、宿主执行、联网、写落点 |
| 修改确认 `confirm` | 同上 | 无 | 宿主上，每次问 | 不问 | 每一次写与执行、写落点 |
| 工作区 `workspace` | 同上 | 主目录、附加可写目录、本会话树建的 worktree、仓库的 git 目录、本会话临时区 | 沙箱内 | 不问 | 范围外的写、宿主执行、写落点 |
| 全权 `full` | 同上 | 全机减宿主控制面 | 宿主上 | 不问 | 不问；写落点照写，另记审计 |

- 宿主控制面任何档位都拒写，不可申请；拒读清单在任何档位都约束工具边界，沙箱里同样读不到；在宿主上执行的命令（全权、修改确认，以及批准过的宿主执行）约束不到。
- 越界策略为 `deny` 时，只读与工作区档要问的一律直接拒；修改确认档不受越界策略影响，它本身就是逐步确认。

## 解析与判定

```ts
type ReachPrincipal = 'owner' | 'other'; // 权限服务的 principalOf

interface ReachInput {
  principal: ReachPrincipal;
  tier: AccessTier;                     // 生效的档位与越界策略，子会话取根会话的
  onBoundary: BoundaryPolicy;
  place: { home: string };              // 主目录：场所的文件夹
  extraRoots: readonly string[];        // 根会话的附加可写目录
  worktrees: readonly string[];         // 本会话树建的 worktree
  gitDirs: readonly string[];           // 主目录、附加目录与 worktree 所在仓库的 git 目录（common dir）
  sessionTmp: string;                   // 本会话临时区
  localPorts: readonly number[];        // 沙箱里拒连的本机端口
  lists: ProtectedLists;
  paths: HostPaths;
}

function resolveReach(input: ReachInput): Reach;   // { exec: 'none' } 或 LocalReach
function judgeReach(reach: Reach, request: ReachRequest): ReachDecision;
```

**上限**：主体为 `owner` 时有本地效果，`exec` 按档位为 `sandbox`（只读、工作区）或 `host`（修改确认、全权）。主体为 `other` 的触及是 `{ exec: 'none' }`：读写执行一律拒（`no-local-effect`），联网放行，交给工具的资格轴（分组闸与等级）管。

**这份触及的落点**：`LocalReach.lists` 是输入的三张清单，落点另按 `gitDirs` 补上两类：git 目录不一定叫 `.git`（裸仓库加 worktree、`--separate-git-dir`），每个 git 目录本身与它里面的落点（见下文「三张清单」的 git 一条）照样拦；把目录伪装成裸仓库少不了的 `HEAD` 是落点，`.git` 与这些 git 目录里的除外。

**要判的目标**：

```ts
type ReachRequest =
  | { effect: 'read' | 'write'; path: string }
  | { effect: 'write'; workflow: string }            // 一份编排定义，按 id
  | { effect: 'exec'; host: boolean }                // host：要在沙箱外执行
  | { effect: 'network'; via: 'url' | 'command' | 'provider' };
```

**判定**：放行；问（带原因）；拒（带规则）。

```ts
type ReachAskReason =
  | { kind: 'tier' }                                                  // 修改确认档
  | { kind: 'boundary'; target: 'write-path' | 'host-exec' | 'network' } // 越界
  | { kind: 'landing' };                                              // 写落点

type ReachDecision =
  | { verdict: 'allow'; landing?: true }            // 全权写落点带 landing：写入并记审计
  | { verdict: 'ask'; reason: ReachAskReason }
  | { verdict: 'deny'; rule: 'no-local-effect' | 'control-plane' | 'deny-read' } // 不可申请
  | { verdict: 'deny'; rule: 'boundary-policy'; reason: ReachAskReason };       // 越界策略为拒
```

写一个路径依次看：宿主控制面（拒）→ 落点（全权放行并带 `landing`，其余问）→ 全权放行 → 修改确认问 → 在不问就能写的根里放行 → 其余为范围外写。读只看拒读清单，本会话临时区总读得到。

## 三张清单

```ts
type PathMatcher =
  | { path: string }                 // 这个路径与它下面的全部
  | { pattern: string }              // 对整条路径的正则
  | { under: string; rest: string }; // 只看 under 这个目录与它下面的；rest 是对去掉 under 之后余下那一截的正则
type PathRule = PathMatcher & { except?: readonly PathMatcher[] };

function protectedLists(input: {
  paths: HostPaths;
  userHome: string;
  platform: NodeJS.Platform;
  form: 'source' | 'npm';
  codeDirs: readonly string[];
  entry?: string;
}): ProtectedLists;
function withRealRoots(lists: ProtectedLists, realOf: (path: string) => string | undefined): ProtectedLists;
function matchesRule(rule: PathRule, path: string, platform: NodeJS.Platform): boolean;
```

`form` 是安装集的形态：源码形态下有 `packages/`，npm 形态是 create-aalis 生成的项目（数据目录在安装集里）。`codeDirs` 是安装集以外、守护进程加载了代码的目录（如经链接装进来的插件）。`entry` 是守护进程的入口文件（启动脚本的真实路径），取不到时不给。正则只用锚点、字符类、分组与选择、量词，沙箱的生成器要能翻译。要锚在某个目录上的正则用 `under` 加 `rest` 给（余下那一截在目录本身是空串，否则以斜杠开头），不把路径拼进 `pattern`：目录才能按真实路径补。

`withRealRoots` 按真实路径补上链接出去的根，路径上有符号链接、`realOf` 给出的真实路径与写法不同的才补：以具体路径为根的规则（`{ path }`）按真实路径再加一份同样的规则，根下的例外随根挪过去；按正则写的规则，例外里以具体路径给的再加一项真实路径（正则按真实路径也中的时候，例外才对得上），只看某个目录下面的（`under`）另按那个目录的真实路径再加一份。真实路径要碰文件系统，由调用方在激活时取好（触及插件；还不存在的，取最近存在的上级的真实路径、接上余下各段，上级或它自己是断掉的链接时顺着指向处取；取不到的不给），之后链接改指向不跟踪。主配置与 `secrets.yaml` 在宿主控制面（`secrets.yaml` 另在拒读清单）里各单列一条，为的是它们链接到别处时能以它们为根补上。

**宿主控制面**（`control`，一律拒写，不可申请）：

- 数据目录下除默认工作区（`workspace`）、聊天窗口的文件夹（`places`）、临时区（`tmp`）与 `self/`（归落点）以外的全部：插件状态、主配置、`secrets.yaml`、日志、`run`、`cache`；
- 守护进程加载的代码：安装集的 `node_modules`、`dist`，源码形态下各包的 `dist` 与 `node_modules`，以及 `codeDirs`。源码本身不在内；
- npm 形态下另有守护进程的入口文件（`entry`）与安装集的 `package.json`（插件发现读它的依赖）。源码形态下它们是在改的源码，不在内。

**持久化与自动执行落点**（`landing`）：

- 数据目录的 `self/` 整个（目录本身也算）：人设、技能等存下来就会自己生效的内容。写它按落点判：只读、修改确认与工作区档要问，全权照写并记审计；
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

拒读不限制写：工作区档照样能写项目里的 `.env`。

## 沙箱策略

```ts
interface SandboxPolicy {
  readDeny: readonly PathRule[];        // 拒读清单
  readAllowWithin: readonly string[];   // 拒读之后放回：本会话临时区
  write: readonly string[];             // 可写的根，含这条命令批准过的范围外写
  writeDeny: readonly PathRule[];       // 落点拒写
  writeExceptions: readonly PathRule[]; // 拒写之后放回：锚定在可写范围各根下的 node_modules，与按落点批准过的确切路径
  controlDeny: readonly PathRule[];     // 宿主控制面拒写，排在所有放行与例外之后
  network: 'off' | 'on';                // on：IP 出网，减去 localPorts
  localPorts: readonly number[];
  unixSockets: readonly string[];       // 可连的 unix socket 所在目录：可写范围与本会话临时区
}

interface SandboxGrants {
  writePaths?: readonly string[];   // 按范围外写批准的路径
  landingPaths?: readonly string[]; // 按落点批准的路径
  network?: boolean;
}

function sandboxPolicyOf(reach: Reach, grants?: SandboxGrants): SandboxPolicy;
```

各段的先后（后面的压过前面的），沙箱的生成器照这个顺序翻译：

- 读：默认可读 → `readDeny` 拒 → `readAllowWithin` 放回；
- 写：默认拒 → `write` 放 → `writeDeny` 拒 → `writeExceptions` 放回 → `controlDeny` 拒。

只有命令在沙箱里执行的触及（只读、工作区档）有沙箱策略，其余调用 `sandboxPolicyOf` 抛错。工作区档开网，只读档断网。

`grants` 是这条命令批准过的提权，按批准时的原因分开放，批准一个目录不连带放回它下面的落点：

- `writePaths`：并进可写的根，其下的落点照样拒写；
- `landingPaths`：在拒写之后只放回那一个确切路径，不含它下面的；
- `network`：只读档里批准过的联网。

宿主控制面批准了也不行。

## 凭据

```ts
const REACH_CREDENTIAL: unique symbol; // Symbol.for('@aalis/api-reach/credential')

interface ReachCredential {
  readonly [REACH_CREDENTIAL]: true;          // 不可枚举
  readonly exec: 'none' | 'sandbox' | 'host';
  readonly home?: string;    // 主目录：当前目录没有值时取它，不写输出位置的工具产物写进这里
  require(request: ReachRequest): Promise<ReachVerdict>;      // 要问时经审批服务问
  allows(effect: 'read' | 'write', realPath: string): boolean; // 存储兜底，含这次调用批准过的一次性目标
  sandboxPolicy(): SandboxPolicy;                             // 带上这次调用批准过的提权
  processEnv(mode: 'sandbox' | 'host'): Promise<Record<string, string>>;
}

type ReachVerdict = { allowed: true } | { allowed: false; message: string };
function isReachCredential(value: unknown): value is ReachCredential;
```

凭据按一次工具调用签发，只由触及插件构造；工具从调用上下文取得后转交给存储与沙箱，不自己拼。存储服务与沙箱用 `isReachCredential` 认凭据，不带品牌符号的对象一律当作没有凭据处理。品牌符号登记在全局符号表里，进程里装了两份本包时也认得；它只在本包与触及插件里出现（守卫 `test/architecture/reach-credential.test.ts`），凭据上的品牌不可枚举，展开或 `Object.assign` 复制出来的对象不带它。品牌防的是漏传、误传：第一方包由守卫禁止拼凭据，插件是可信代码，进程内蓄意伪造挡不住。

- `exec`、`home` 按签发时的触及；`require`、`allows` 与 `sandboxPolicy` 每次按会话当时的设置重算，签发之后降档立即生效。
- `require` 判不行时，`message` 写明要做什么、为什么不行、能不能申请；宿主控制面与拒读清单写明不可申请。
- `processEnv`：子进程环境只从凭据来。`host` 是 owner 的 login shell 环境；`sandbox` 是同一份环境，只去掉 `AALIS_*` 与 `SSH_AUTH_SOCK`，再注入沙箱要的几项（见 [plugin-reach](../plugins/plugin-reach.md#子进程环境)）。没有本地效果的凭据抛错。
- `sandboxPolicy` 只在 `exec` 为 `sandbox` 时可取，其余抛错。

## 服务

```ts
type DirCheck = { path: string } | { refusal: TextRef }; // 能用时是真实路径；不能用时是写给人看的原因

interface ReachService {
  forCall(call: OriginTurn): Promise<ReachCredential>;
  homeOf(sessionId: string): string;
  checkDir(given: string): Promise<DirCheck>;
  addDir(sessionId: string, given: string): Promise<DirCheck>;
  removeDir(sessionId: string, given: string): Promise<string | undefined>;
}

const reach = defineService<ReachService>('reach');
```

- `forCall`：按一次工具调用签发凭据。`OriginTurn` 是 api-authority 判发起类别与主体要的回合信息（会话、平台、发言者、授权身份、入站回合），与执行守卫上下文同一口径。没有本地效果的调用拿到 `exec` 为 `none` 的凭据，子会话不挂在会话树上时同样（见开头）。
- `homeOf`：会话的主目录，即它所属场所的文件夹，子会话随根会话。按此刻的场所现算（按 id 兜底建档的会话补记成房间之后，主目录随之换成窗口的文件夹），文件夹不保证已经建出。签发的凭据带的 `home`、`addDir` 判重叠时用的主目录都是它。
- `checkDir`：判人给的一个目录能不能当项目工作区（下文第 1 到 5 条），只判不写：能用时由调用方把 `path` 记到场所上（会话管理的 `addWorkspace` 不碰文件系统、不校验）。
- `addDir`：给这个会话加一个附加目录：判完第 1 到 5 条再判第 6 条，都过了就把真实路径接在根会话已有的附加目录后面（子会话里调，记在根会话上）。同时来的几次各自判完再写，不会记下相同或互相重叠的目录。会话不在会话表里时，判过之后记不上去，抛会话管理的错。
- `removeDir`：去掉这个会话的一个附加目录。人给的写法（`~` 换成用户主目录，去掉尾斜杠与多余的分隔符）与记下的哪几条是同一个目录（`matchesRule` 两个方向都中）就去掉哪几条；没有写法对得上的，再拿它现在的真实路径找（经符号链接给出的；真实路径的取法同「目录的判法」第 2 条）。写法里有 `..` 时只按真实路径找，取不到真实路径的什么都不去掉（经链接再回上级，字面上消掉 `..` 得到的是另一个目录）。交回去掉的第一条记下的写法；没有对得上的交回 `undefined`，什么都不改，写法不收的、会话不在会话表里的也一样。写法对得上的优先：照列出的写法点的是那一条，它的真实路径碰巧是另一条记下的目录时不连带去掉。记下的条目不取真实路径，照记下的写法给一定对得上：目录已从磁盘上删掉、改了大小写、挪走后原处换成链接都一样。
- 原因是文字对象，写明是哪一条、带上路径（写法不收时是收到的写法），各入口照原样显示。

### 目录的判法

按下面的次序判，先命中的为准。前五条是 `checkDir` 判的，`addDir` 判完这五条再判第六条。清单与签发凭据用的是同一份（以具体路径为根的规则按真实路径补过），路径比较一律用 `matchesRule`（macOS 与 Windows 不分大小写）。

1. **写法**：只收绝对路径与 `~` 开头的写法（`~` 本身，或 `~` 后接路径分隔符），`~` 换成操作系统用户的主目录，只换开头：后面的 `..` 不在字面上消掉，由下一条取真实路径时按磁盘解析（经链接之后再回上级，与字面上消掉不是一回事）。相对路径与 `~名字` 拒。
2. **存在且是目录**：取真实路径（符号链接解开）；取不到（不存在、读不到）拒，真实路径不是目录拒。macOS 上同一个目录另有不经符号链接的写法，取真实路径不会换回来，这里换：内核认的 `/.nofollow` 前缀（后面接的路径与不带前缀的是同一个目录）去掉；经数据卷的写法（`/System/Volumes/Data` 打头）给出的，去掉这段前缀之后还是同一个目录、不带前缀的写法自己也是真实路径时（根目录下指到数据卷里的符号链接不算，如 `/home`）取不带前缀的写法；拿来比的用户主目录、安装集、数据目录各处与清单的根都经同一个取法。此后各条按真实路径判，交回的也是真实路径。
3. **太宽**：根目录（上级是它自己）与用户主目录本身拒。
4. **受保护**：在数据目录里拒，不看例外（默认工作区、聊天窗口的文件夹、`self`、日志、临时区都算；数据目录或它布局里的目录经符号链接放到别处时，那里也算）；落在宿主控制面或拒读清单里（例外照常算）拒。
5. **包住受保护的**：拒读清单里以具体路径为根的规则（`{ path }`），有哪一条的根在这个目录里面（根不存在也算）拒；数据目录或它布局里的目录经符号链接放到别处时，那个地方在这个目录里面的同样拒。按正则写的规则（`.env*` 这类按名字的、同一部署下别的实例的数据目录）不算。macOS 上这些根按数据卷的写法（前面加 `/System/Volumes/Data`）再比一次：`/System`、`/System/Volumes/Data` 这类换不成短写法的目录装着整个数据卷，同样拒。
6. **与这个会话已有的重叠**：与这个会话的主目录、根会话已有的附加目录或 worktree 相同，或是其中某个的上级、下级，拒。子会话按根会话的记录判。
