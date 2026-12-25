import { once } from 'node:events';
// biome-ignore lint/style/noRestrictedImports: 受保护的路径按操作系统用户的主目录生成
import { homedir } from 'node:os';
import { dirname, join, resolve } from 'node:path';
import type { PromptContribution } from '@aalis/api-agent'; // 另带 agent:prompt 贡献点与 agent:llm:before 钩子的键类型（declaration merging）
import { authority } from '@aalis/api-authority';
import { commands } from '@aalis/api-commands';
import { contributions } from '@aalis/api-contributions';
import { doctor } from '@aalis/api-doctor';
import { events } from '@aalis/api-events';
import { gateway, parseWindowKey, windowDirSegments } from '@aalis/api-gateway';
import { hooks } from '@aalis/api-hooks';
import { envPrefix, type HostPaths, hostPaths } from '@aalis/api-host-paths';
import { network } from '@aalis/api-network';
import { processService } from '@aalis/api-process';
import {
  ACCESS_TIERS,
  type AccessTier,
  type CommandProxy,
  judgeReach,
  matchesRule,
  type NetworkSetting,
  NO_LOCAL_EFFECT,
  type ProtectedLists,
  type Reach,
  type ReachService,
  reach,
  resolveReach,
  type SessionBoundary,
  TIER_TRAITS,
  withRealRoots,
} from '@aalis/api-reach';
import { sandbox } from '@aalis/api-sandbox';
import { roomClass, rootSessionOf, type SessionPlace, sessionManager } from '@aalis/api-session-manager';
import { sessionSettings } from '@aalis/api-session-settings';
import { isStorageNotFound, storage } from '@aalis/api-storage';
import type {} from '@aalis/api-webui'; // 加载插件定义的 subsystem 字段声明
import {
  type BoundOf,
  config,
  definePlugin,
  lifecycle,
  liveConfig,
  logger,
  optional,
  ownHostConfig,
  provide,
} from '@aalis/core';
import { defineConfig, parseConfig } from '@aalis/schema-config';
import { TextError, type TextRef, textLines, textOf, toSource } from '@aalis/schema-i18n';
import { diskAnswers } from '@aalis/util-node-content-dirs';
import { issueCredential, refusalOf } from './credential.js';
import { type GuardContext, guardField, guardRules, protectedNote, type ReachPaths } from './guards.js';
import {
  canonicalPath,
  codeDirsOf,
  ensureDir,
  entryOf,
  formOf,
  gitDirOf,
  linkedGuards,
  realOf,
  realRootsOf,
} from './host-dirs.js';
import { type InstructionFile, instructionFileProblem, layersBelow, projectInstructions } from './instructions.js';
import { type Env, envOf, loginEnvs, type ShellCredential, workspaceEnvs } from './process-env.js';
import { SWEEP_EVERY_MS, sessionTmpOf, sessionTmpUri, sweepSessionTmp } from './session-tmp.js';
import { t } from './texts.js';
import { checkWorkDir, expandDir, overlapRefusal, sameDir } from './work-dir.js';

// ════════════════════════════════════════════════════════════
// plugin-reach —— 触及服务（契约见 @aalis/api-reach）
//
// 按一次工具调用签发凭据，不看这一轮是谁（谁能做交给门槛），找不到根会话的子会话没有本地效果；主目录是会话管理给的场所的
// 文件夹（现算，不建），附加目录取会话所在场所的记录，档位、免确认、要人批时与联网是本插件的四项按会话
// 设置（每次判的时候按这次调用的入口平台现读），仓库的 git 目录按磁盘找，两张受保护的清单在激活时按插件配置的两项、数据目录
// 布局与真实路径算好；交给
// api-reach 的 resolveReach 定上限。主目录、附加目录、git 目录与命令联网经的公网代理在签发时取好。场所的主目录另经 homeOf 给出。另管本会话临时区
// 与子进程环境，判人给的目录能不能当项目工作区、给场所增删附加目录，并登记在会话里看与改它所在场所的附加目录的
// /dir status、/dir add、/dir rm，与看、改档位的 /mode。
// ════════════════════════════════════════════════════════════

/** 「系统沙箱」诊断的检查项 id */
const SANDBOX_CHECK = 'reach.sandbox';

/** 全局的项目指令：本插件内容目录里的这个文件 */
const GLOBAL_INSTRUCTIONS = 'AALIS.md';

/** /init 交给她的说明：file 是项目根下的 AALIS.md */
const initPrompt = (file: string) =>
  `请读这个项目，在 ${file} 写一份简短的项目指令：项目是做什么的、目录怎么分、怎么构建与跑测试、写代码要守的约定。` +
  '先看说明文档、构建与测试的配置和源码目录；这个文件已经有了的，读它、按现在的项目改写。只写在这个项目里做事用得上的。';

/** 五档的名字与一句说明：设置的可选项与 /mode 的列表都按 ACCESS_TIERS 的先后取 */
const TIER_TEXTS: Record<AccessTier, { label: TextRef; summary: TextRef }> = {
  off: { label: t('tierOff'), summary: t('tierOffSummary') },
  readonly: { label: t('tierReadonly'), summary: t('tierReadonlySummary') },
  isolated: { label: t('tierIsolated'), summary: t('tierIsolatedSummary') },
  workspace: { label: t('tierWorkspace'), summary: t('tierWorkspaceSummary') },
  full: { label: t('tierFull'), summary: t('tierFullSummary') },
};

// 四项都可按会话覆盖：适用全部会话种类，子会话建立时照抄父会话此刻的值、之后固定；只有 owner 能改。档位哪一层都没设时见
// unsetTier。它们管放行，是严格字段（onInvalid: 'error'）：某一层的值认不出时不取更宽的一层，按最窄的算（valuesOf）
const configSchema = defineConfig({
  tier: {
    type: 'select',
    label: t('tierLabel'),
    description: t('tierDescription'),
    options: ACCESS_TIERS.map(tier => ({ label: TIER_TEXTS[tier].label, value: tier })),
    onInvalid: 'error',
    session: { prominence: 'composer', fixedInChild: true, unset: t('tierUnset') },
  },
  noConfirm: {
    type: 'boolean',
    label: t('noConfirmLabel'),
    description: t('noConfirmDescription'),
    default: false,
    onInvalid: 'error',
    session: { prominence: 'common', fixedInChild: true, popoverOf: 'tier' },
  },
  onBoundary: {
    type: 'select',
    label: t('onBoundaryLabel'),
    description: t('onBoundaryDescription'),
    options: [
      { label: t('onBoundaryAsk'), value: 'ask' },
      { label: t('onBoundaryDeny'), value: 'deny' },
    ],
    default: 'ask',
    onInvalid: 'error',
    session: { prominence: 'advanced', fixedInChild: true },
  },
  network: {
    type: 'select',
    label: t('networkLabel'),
    description: t('networkDescription'),
    options: [
      { label: t('networkTier'), value: 'tier' },
      { label: t('networkOn'), value: 'on' },
      { label: t('networkOff'), value: 'off' },
    ],
    default: 'tier',
    onInvalid: 'error',
    session: { prominence: 'advanced', fixedInChild: true },
  },
  limitSeconds: {
    type: 'number',
    label: t('limitSecondsLabel'),
    description: t('limitSecondsDescription'),
    default: 1800,
    min: 1,
    // 计时器能表示的最长时限（2147483647 毫秒）：超过时 Node 按 1 毫秒算，命令一起就被当成超时停下
    max: 2_147_483,
    integer: true,
    live: true,
  },
  limitCpuSeconds: {
    type: 'number',
    label: t('limitCpuLabel'),
    description: t('limitCpuDescription'),
    default: 600,
    min: 1,
    integer: true,
    live: true,
  },
  limitFolderMegabytes: {
    type: 'number',
    label: t('limitFolderLabel'),
    description: t('limitFolderDescription'),
    default: 1024,
    min: 1,
    integer: true,
    live: true,
  },
  limitFolderEntries: {
    type: 'number',
    label: t('limitFolderEntriesLabel'),
    description: t('limitFolderEntriesDescription'),
    default: 50_000,
    min: 1,
    integer: true,
    live: true,
  },
  // 下面三项写错的整份不用：拒绝激活，不悄悄回落到默认
  instructionFiles: {
    type: 'list',
    label: t('instructionFilesLabel'),
    description: t('instructionFilesDescription'),
    default: ['AALIS.md', 'AGENTS.md'],
    onInvalid: 'error',
    validate: value => (value as string[]).map(instructionFileProblem).find(problem => problem !== undefined),
  },
  guardReadWrite: guardField('guardReadWrite', process.platform),
  guardWrite: guardField('guardWrite', process.platform),
});

const uses = {
  provide,
  events,
  lifecycle,
  logger,
  config,
  /**
   * 按会话读四项设置，/mode 按发出者的身份改本会话那一层。必需：不在时各会话取插件配置里的值，比某个会话设的宽，降了档的
   * 会话就回到了全局的档位
   */
  sessionSettings,
  /** 按会话字段的全局层与隔离档的上限：宿主配置文档里本实例的那一段 */
  document: optional(ownHostConfig),
  /** 宿主的数据目录布局：内置类别按它与存储给的几处 */
  paths: hostPaths,
  /**
   * 状态、缓存、临时区、默认工作区、聊天窗口的文件夹与存下来就生效的内容这几处位置向它要，激活时取一次。必需：没有它给不出
   * 默认工作区、窗口的文件夹与本会话临时区
   */
  storage,
  /** 会话记录、场所与工作区 */
  sessionManager,
  /** 取 owner 的 login shell 环境；缺席时子进程用守护进程的环境 */
  process: optional(processService),
  /** 沙箱里的命令联网只经它给本实例的公网代理；缺席时该联网的命令按断网跑，回给模型的结果写明原因 */
  network: optional(network),
  /** 判这一轮是不是 owner 自己的（子进程带不带登录环境）；缺席时一律按不是 */
  authority: optional(authority),
  /** /dir 一组与 /mode；缺席时登记留着，它上线后生效 */
  commands: optional(commands),
  /** 给模型的环境说明与项目指令；缺席时同样登记留着 */
  contributions: optional(contributions),
  /** 一轮中间给到她的项目指令；缺席时同样登记留着 */
  hooks: optional(hooks),
  /** /init 经它以敲指令的人的身份起一轮；缺席时 /init 报错 */
  gateway: optional(gateway),
  /**
   * 命令进不进得了沙箱：不在或报不能用时，命令在沙箱里跑的档位每条命令都按在本机执行来批（prepareCommand 判）；审批卡、/mode、
   * 给模型的环境说明与「系统沙箱」诊断写明原因，每次现看
   */
  sandbox: optional(sandbox),
  /** 「系统沙箱」诊断；缺席时登记留着，它上线后生效 */
  doctor: optional(doctor),
};
type Caps = BoundOf<typeof uses>;

export default definePlugin({
  name: '@aalis/plugin-reach',
  displayName: t('displayName'),
  subsystem: 'authority',
  configSchema,
  uses,
  apply: run,
});

async function run(caps: Caps): Promise<void> {
  const { events, lifecycle, logger } = caps;
  const sm = caps.sessionManager.use;
  const lookup = (id: string) => sm.getSession(id);
  /**
   * 档位哪一层都没设时按受众（子会话取根会话的）：受众里有别人的（群、别人的私聊）是隔离档，别的（owner 的会话与私聊、内部
   * 会话）是工作区档。权限服务不在时认不出 owner，私聊都按受众里有别人
   */
  const unsetTier = (sessionId: string): AccessTier =>
    roomClass(lookup(sessionId), lookup, (p, u) => caps.authority.present && caps.authority.use.isOwner(p, u)) ===
    'room'
      ? 'isolated'
      : 'workspace';
  // 同一个值作为档位的 actual 交给会话设置：会话的行上写出来，编辑从它开始，建子会话时写下。在场所里新建的根会话由会话协议的
  // 客户端建（WebUI、终端），只有 owner 在，是工作区档：新会话页上照样写出来
  const fields = caps.sessionSettings.use.fields(configSchema, caps, {
    tier: (sessionId, _at, newSession) => {
      const value = sessionId !== undefined ? unsetTier(sessionId) : newSession && 'workspace';
      return value && { value, label: TIER_TEXTS[value].label };
    },
  });
  /**
   * 会话此刻生效的各项：档位没设时按受众；坏值原样交来，按最窄的算（关闭、不免确认、直接拒绝、不联网）。触及读这四项只经这里
   */
  const valuesOf = (
    sessionId: string,
    at: Parameters<typeof fields.get>[1],
  ): SessionBoundary & { network: NetworkSetting } => {
    const { tier, noConfirm, onBoundary, network } = fields.get(sessionId, at);
    return {
      tier: tier === undefined ? unsetTier(sessionId) : (ACCESS_TIERS.find(each => each === tier) ?? 'off'),
      noConfirm: noConfirm === true,
      onBoundary: onBoundary === 'ask' ? 'ask' : 'deny',
      network: network === 'tier' || network === 'on' ? network : 'off',
    };
  };
  const cfg = parseConfig(configSchema, caps.config.use, logger.use);
  const live = liveConfig(configSchema, caps);
  /** 此刻没有可用的沙箱的原因：没有插件提供，或提供的那一家报不能用；能用时没有 */
  const noSandbox = (): TextRef | undefined => {
    if (!caps.sandbox.present) return t('sandboxMissing');
    const { status } = caps.sandbox.use;
    return status.available ? undefined : status.reason;
  };
  /** 命令在沙箱里跑的几档的名字：没有可用的沙箱时，这几档的命令每条都要批准 */
  const sandboxTiers = ACCESS_TIERS.filter(tier => TIER_TRAITS[tier].exec === 'sandbox').map(
    tier => TIER_TEXTS[tier].label,
  );

  // 清单与路径比较一律用真实路径：安装集可能经符号链接给出，用户主目录同理；清单里链接出去的根按真实路径补一份
  const given = caps.paths.use;
  const app = await canonicalPath(given.app, process.platform);
  const userHome = await canonicalPath(homedir(), process.platform);
  // 存储定的几处按它的根取：状态（data 根）、缓存、临时区、默认工作区（workspace 根）、聊天窗口的文件夹、存下来就生效的内容
  // （self 根）与会话附件
  const [state, cache, tmp, workspace, places, self, attachments] = await Promise.all(
    ['data:/', 'cache:/', 'tmp:/', 'workspace:/', 'places:/', 'self:/', 'attachments:/'].map(uri =>
      caps.storage.use.resolveLocalPath(uri),
    ),
  );
  // 业务句柄是转发句柄，展开得不到成员：在它之上换掉 app、加上存储给的几处，其余沿原型链读
  const paths: ReachPaths = Object.assign(Object.create(given) as HostPaths, {
    app,
    state,
    cache,
    tmp,
    workspace,
    places,
    self,
    attachments,
  });
  const deployment: GuardContext = {
    paths,
    userHome,
    platform: process.platform,
    form: await formOf(app),
    codeDirs: await codeDirsOf(app),
    entry: await entryOf(),
    rootPath: root => caps.storage.use.resolveLocalPath(`${root}:/`),
  };
  const declared: ProtectedLists = {
    platform: process.platform,
    guardReadWrite: await guardRules('guardReadWrite', cfg.guardReadWrite, deployment),
    guardWrite: await guardRules('guardWrite', cfg.guardWrite, deployment),
  };
  const { real: realRoots, links } = await realRootsOf(declared, logger.use);
  const widened = withRealRoots(declared, root => realRoots.get(root));
  // 途经的链接只拦它本身：它指到的目录里别的不在清单里
  const lists: ProtectedLists = {
    ...widened,
    guardWrite: [...widened.guardWrite, ...links.map(link => ({ under: link, rest: '^$' }))],
  };
  const withLinked = linkedGuards(lists, logger.use);
  // 沙箱里的 npm 用的副本照它抄：激活时走到的那个文件，之后途经的链接被换掉也不跟过去
  const npmrcAt = join(userHome, '.npmrc');
  const npmrc = await realOf(npmrcAt, lists.platform).catch(() => npmrcAt);
  /** 数据目录的真实路径，取不到时是它的写法：按布局取，不看清单里有没有它（配置里可以去掉它那一类） */
  const dataDir = await realOf(paths.data, process.platform).catch(() => paths.data);
  /**
   * 目录校验的上下文。认作在数据目录里的是数据目录与布局里各目录的真实路径：布局里的目录自己是链接、指到数据目录外时，那里
   * 同样算，是断掉的链接时（指向处还没建）按指向处算。每次判的时候现取（运行中把某个目录挪走、原处换成链接的也认），取不到
   * 的略过
   */
  const workDirs = async () => {
    const layout = [
      paths.state,
      paths.logs,
      paths.cache,
      paths.run,
      paths.tmp,
      paths.self,
      paths.workspace,
      paths.places,
      paths.attachments,
    ];
    const real = await Promise.all(layout.map(dir => realOf(dir, lists.platform).catch(() => undefined)));
    return { userHome, dataRoots: [dataDir, ...real.filter(dir => dir !== undefined)], lists };
  };
  /**
   * 围栏的根里由存储给的三处（窗口的文件夹、默认工作区、本会话临时区）按的目录，激活时取一次真实路径：凭据把要判的路径规整
   * 成真实路径，根也得是同一种写法（owner 把这些目录链接到别处时也对得上）。之后链接改指向不跟踪：根是宿主定的，运行中被换成
   * 指到别处的链接时不跟过去，经它够到的按范围外判。本会话临时区的建、删与清扫都按这一份。附加目录与登记的工作区记下的就是真实
   * 路径
   */
  const [placesDir, workspaceDir, tmpDir] = await Promise.all(
    [paths.places, paths.workspace, paths.tmp].map(dir => realOf(dir, lists.platform)),
  );
  /**
   * 从 dir 往上找 git 目录时停下的地方（gitDirOf 不看它与它上面的 .git）：宿主建的目录（窗口的文件夹、默认工作区与它里面的项目）
   * 走到所在的存储根就停，places 根本身不看，workspace 根自己是仓库时照算；别的（owner 登记的附加目录与工作区）走到数据目录。
   * 交进来的目录都是激活时定下（或登记时记下）的真实路径，gitDirOf 逐级按字面比，停下的地方同样只认真实路径。这几个根链接到
   * 某个仓库里时，往上不会找到那个仓库
   */
  const gitStopOf = (dir: string): string => {
    const within = (root: string) => matchesRule({ path: root }, dir, lists.platform);
    if (within(placesDir)) return placesDir;
    if (within(workspaceDir)) return dirname(workspaceDir);
    return dataDir;
  };
  /**
   * 别的场所的文件夹归「本应用的数据与密钥」：那一类的数据目录规则放过了放窗口文件夹的目录，勾着它时按会话补上，本会话的
   * 主目录除外（见 reachOf）
   */
  const guardsPlaces = cfg.guardReadWrite.includes('@aalis-data');
  const instancePrefix = envPrefix(given.name);
  const capturing = { userHome, logger: logger.use, signal: lifecycle.use.signal };
  const loginEnv = loginEnvs({ process: caps.process, ...capturing });
  const workspaceEnv = workspaceEnvs({ sandbox: caps.sandbox, ...capturing });

  /** 在后台删着的临时区（删会话时与清扫时删的），按会话：同一个会话的至多一次在删 */
  const deleting = new Map<string, Promise<void>>();
  /** 客户端报的环境快照，按根会话 */
  const snapshots = new Map<string, Readonly<Record<string, string>>>();
  /** 各会话在一轮里碰过、还没看过那里有没有指令文件的路径。只在内存里：重载时丢掉，再碰到时补上 */
  const touched = new Map<string, Set<string>>();
  /** 插件登记的只读根（按给的写法），记登记了几次，撤回到零才去掉 */
  const sharedRoots = new Map<string, number>();

  /** 命令联网经的公网代理：向网络服务按本实例取；网络服务不在或给不出时是原因 */
  async function proxyOf(): Promise<CommandProxy> {
    if (!caps.network.present) return { unavailable: '没有网络服务，请启用 @aalis/plugin-network' };
    try {
      return { port: Number(new URL(await caps.network.use.publicProxy()).port) };
    } catch (err) {
      return { unavailable: `取不到网络服务的公网代理（${toSource(textOf(err))}）` };
    }
  }

  /**
   * 会话的主目录与它所在场所的附加目录（同一个场所里的会话共用）：子会话随根会话；找不到根会话的（不在会话表里或父会话链
   * 断了）附加目录为空
   */
  function dirsOf(sessionId: string) {
    const place = rootedPlace(sessionId);
    return { home: service.homeOf(sm.placeOf(sessionId)), extraRoots: place ? extraOf(place) : [] };
  }

  /** 场所记录上的附加目录；这个键上记录的种类与给的对不上时不是这个场所的，没有 */
  function extraOf(place: SessionPlace): readonly string[] {
    const record = sm.getPlace(place.key);
    return (record?.kind === place.kind && record.extraRoots) || [];
  }

  /** 场所对应的登记的工作区；聊天窗口与没登记的工作区键没有 */
  function workspaceOf(place: SessionPlace) {
    return sm.listWorkspaces().find(each => place.key === `workspace:${each.id}`);
  }

  /** 会话所在的场所；找不到根会话的（不在会话表里或父会话链断了）没有，不能把它的附加目录记到别的场所上 */
  function rootedPlace(sessionId: string) {
    const root = rootSessionOf(sm.getSession(sessionId), lookup);
    return root && sm.placeOf(root.id);
  }

  /**
   * 一个会话的触及，返回每次调用都重算的函数：主目录、场所的附加目录、它们所在仓库的 git 目录（按磁盘找，异步）、
   * 命令联网经的公网代理、插件登记的只读根（取真实路径）与隔离档的上限在这里取好，档位、要人批时与联网每次重算时现读（platform 是这次调用的入口平台）。git 目录对主目录与每个附加目录都找，
   * 停在哪见 gitStopOf：数据目录在某个仓库里时（源码形态的部署）、places 或 workspace 根链接到某个仓库里时，再往上会找到那个
   * 仓库，不能把它算成可写；默认工作区或它里面的项目自己是仓库时，找到的是它自己的。在的盘没回话时找不了，.git 照样按名字拦（guards.ts）
   */
  async function reachOf(sessionId: string, platform: string): Promise<() => Reach> {
    const { home, extraRoots } = dirsOf(sessionId);
    const repos = await Promise.all(
      [home, ...extraRoots].map(async dir => ({
        dir,
        found: await gitDirOf(dir, gitStopOf(dir), lists.platform).catch(() => []),
      })),
    );
    const found = repos.flatMap(repo => repo.found);
    const gitDirs = [...new Set(found.filter(each => each.recognized).map(each => each.path))];
    const guardOnlyGitDirs = [...new Set(found.filter(each => !each.recognized).map(each => each.path))];
    const proxy = await proxyOf();
    const sharedReadRoots = await Promise.all([...sharedRoots.keys()].map(root => realOf(root, lists.platform)));
    const sessionTmp = sessionTmpOf(tmpDir, sessionId);
    const currentDir = sm.getSession(sessionId)?.currentDir ?? home;
    const linked = await withLinked(
      repos.map(({ dir, found }) => ({
        dir,
        layers: layersBelow(dir, currentDir),
        gitDirs: found.map(each => each.path),
      })),
    );
    // 放窗口文件夹的目录整个读写都要批，本会话的主目录除外：只有窗口的会话的主目录在它下面
    const sessionLists = guardsPlaces
      ? { ...linked, guardReadWrite: [...linked.guardReadWrite, { path: placesDir, except: [{ path: home }] }] }
      : linked;
    // 上限只量宿主给这个会话建的可写处：聊天窗口的文件夹（工作区的主目录是 owner 的）与本会话临时区
    const { limitSeconds, limitCpuSeconds, limitFolderMegabytes, limitFolderEntries } = live();
    const limits = {
      seconds: limitSeconds,
      cpuSeconds: limitCpuSeconds,
      bytes: limitFolderMegabytes * 1024 * 1024,
      entries: limitFolderEntries,
      folders: sm.placeOf(sessionId).kind === 'window' ? [home, sessionTmp] : [sessionTmp],
    };
    // 签发时在会话表里的会话，之后它或它的根会话删掉了：按会话的设置跟着没了，档位会按查不到的会话落回工作区档。与签发时找不到
    // 根会话的同样按没有本地效果
    const listed = lookup(sessionId) !== undefined;
    const now = (): Reach =>
      listed && !rootSessionOf(lookup(sessionId), lookup)
        ? NO_LOCAL_EFFECT
        : resolveReach({
            ...valuesOf(sessionId, { platform }),
            home,
            extraRoots,
            gitDirs,
            guardOnlyGitDirs,
            sessionTmp,
            proxy,
            sharedReadRoots,
            limits,
            lists: sessionLists,
          });
    // 存着档位的、判 owner 的先停了（停机、重载），此刻读到的是缺省值，不是主人设的：照最后一次读得到时的
    const asked = caps.authority.present;
    let last = now();
    return () => {
      if (caps.sessionManager.present && caps.sessionSettings.present && (caps.authority.present || !asked))
        last = now();
      return last;
    };
  }

  const service: ReachService = {
    async forCall(call) {
      // 找不到根会话的子会话没有本地效果：根会话正在删、它下面的还没删到，或读回的坏数据。会话管理对它给默认工作区，不是它这棵
      // 会话树的场所
      const session = sm.getSession(call.sessionId);
      const place = sm.placeOf(call.sessionId);
      const snapshot = () => {
        const root = rootSessionOf(sm.getSession(call.sessionId), lookup);
        return root && snapshots.get(root.id);
      };
      const deps = {
        npmrc,
        instancePrefix,
        // 快照在取环境的那一刻读：签发之后才报的同样用上
        baseEnv: async () => snapshot() ?? loginEnv(),
        ...(place.kind === 'workspace' && {
          workspaceEnv: (login: Readonly<Env>, shellCredential: ShellCredential) =>
            snapshot() ? undefined : workspaceEnv.get(call.sessionId, service.homeOf(place), login, shellCredential),
        }),
        owner: caps.authority.present && caps.authority.use.meetsLevel(call.people, 'owner'),
        canonical: (path: string) => diskAnswers(path).then(() => realOf(path, lists.platform)),
        currentDir: session?.currentDir,
        noSandbox,
        touched: (path: string) => {
          if (!call.inbound) return;
          const paths = touched.get(call.sessionId);
          if (paths) paths.add(path);
          else touched.set(call.sessionId, new Set([path]));
        },
        expectWrite: (path: string) => (caps.sandbox.present && caps.sandbox.use.expectWrite?.(path)) || (() => {}),
      };
      const credential =
        session !== undefined && !rootSessionOf(session, lookup)
          ? issueCredential(() => NO_LOCAL_EFFECT, deps, '这个子会话找不到根会话（父会话链断了）')
          : issueCredential(await reachOf(call.sessionId, call.platform ?? 'unknown'), deps);
      // 有本地效果的凭据带主目录与本会话临时区，建的就是凭据里的这两处（激活时定下的真实路径，不跟随换进来的链接）
      const { home, sessionTmp } = credential;
      if (home !== undefined && sessionTmp !== undefined) {
        // 临时区还在删（会话删了又按 id 建回来、清扫正删着它）：先等它删完再建，免得删掉新建的；删不掉的由要删的一方记 warn
        await deleting.get(call.sessionId)?.catch(() => {});
        await ensureDir(sessionTmp, 0o700);
        // 聊天窗口的文件夹第一次要用时才建（默认工作区的目录是存储建的，项目的是登记时就在的）；一段超过文件名的上限时建不出，在这里抛错
        if (place.kind === 'window') await ensureDir(home);
      }
      return credential;
    },
    reportEnv(sessionId, env) {
      const root = rootSessionOf(sm.getSession(sessionId), lookup);
      if (root) snapshots.set(root.id, envOf(env));
    },
    boundaryOf(sessionId, platform) {
      const { tier, onBoundary, noConfirm } = valuesOf(sessionId, { platform });
      return { tier, onBoundary, noConfirm };
    },
    // 窗口是 `<places>/<平台段>/<类型段>/<目标段>`，默认工作区是默认工作区目录，项目工作区是登记的目录，按会话管理此刻登记的
    // 工作区现算；对不上任何工作区的不落回默认工作区目录
    homeOf(place) {
      if (place.kind === 'window') {
        // 工作区的键不是窗口键：以它的前缀开头的，会话管理不记成窗口，这里同样不给文件夹
        const parts = place.key.startsWith('workspace:') ? undefined : parseWindowKey(place.key);
        if (!parts) throw new Error(`场所键不是窗口键（平台:类型:目标）：${place.key}`);
        return join(placesDir, ...windowDirSegments(parts));
      }
      const workspace = workspaceOf(place);
      if (!workspace) throw new Error(`没有登记这个工作区：${place.key}`);
      return workspace.root ?? workspaceDir;
    },
    checkDir: async given => checkWorkDir(given, await workDirs()),
    async addDir(place, given) {
      const check = await checkWorkDir(given, await workDirs());
      if ('refusal' in check) return check;
      // 从读场所此刻的目录到写入不再等待（会话管理在第一次等待之前就改好了值）：同时来的几次里，后判的看得到先写的
      const home = service.homeOf(place);
      const extraRoots = extraOf(place);
      const refusal = overlapRefusal(check.path, [home, ...extraRoots], lists.platform);
      if (refusal) return { refusal };
      await sm.setExtraRoots(place, [...extraRoots, check.path]);
      return check;
    },
    async removeDir(place, given) {
      const written = expandDir(given, userHome);
      if (written === undefined) return undefined;
      // 规整后的写法对得上照列出的写法给的（目录已从磁盘上删掉、原处换成了链接也一样）；没有写法对得上的，才拿它现在的真实
      // 路径找经链接给出的。写法对得上的优先：照列出的写法点的是那一条，它的真实路径碰巧是另一条记下的目录时不连带去掉。
      // 记下的条目不取真实路径：记下的写法就是可写范围认的那一份
      const real = await diskAnswers(written)
        .then(() => canonicalPath(written, lists.platform))
        .catch(() => undefined);
      // 读与写之间不再等待，同 addDir
      const extraRoots = extraOf(place);
      const named = (form: string) => extraRoots.filter(dir => sameDir(form, dir, lists.platform));
      // 写法里有 .. 时，字面上消掉它与磁盘上经链接再回上级不是一回事：只按真实路径认，取不到的什么都不去掉
      const dotted = written.split(lists.platform === 'win32' ? /[\\/]/ : '/').includes('..');
      const literal = dotted ? [] : named(resolve(written));
      const gone = literal.length > 0 || real === undefined ? literal : named(real);
      if (gone.length > 0) {
        await sm.setExtraRoots(
          place,
          extraRoots.filter(dir => !gone.includes(dir)),
        );
      }
      return gone[0];
    },
    // 撤回只由登记者绑定里的归属表调用，每条登记至多一次
    shareReadRoot(path) {
      sharedRoots.set(path, (sharedRoots.get(path) ?? 0) + 1);
      return () => {
        const left = sharedRoots.get(path)! - 1;
        if (left === 0) sharedRoots.delete(path);
        else sharedRoots.set(path, left);
      };
    },
  };

  // 本机的范围随档位变：档位许可的读、写、跑命令与联网在范围内。说明交给权限的实现列出
  const tier = 'tier' satisfies keyof typeof configSchema;
  const where = t('scopeWhere');
  const scopes = caps.contributions.use;
  scopes.contribute('authority:scope', {
    id: 'local:read',
    label: t('scopeReadLabel'),
    rule: t('scopeReadRule'),
    field: tier,
    where,
  });
  scopes.contribute('authority:scope', {
    id: 'local:write',
    label: t('scopeWriteLabel'),
    rule: t('scopeWriteRule'),
    field: tier,
    where,
  });
  scopes.contribute('authority:scope', {
    id: 'local:exec',
    label: t('scopeExecLabel'),
    rule: t('scopeExecRule'),
    field: tier,
    where,
  });
  scopes.contribute('authority:scope', {
    id: 'local:network',
    label: t('scopeNetworkLabel'),
    rule: t('scopeNetworkRule'),
  });

  // 给模型的环境说明：档位一行；命令在沙箱里跑的档位另一行按两项配置的条目写出受保护的路径与碰到时怎么申请（不写的话她事先不
  // 知道哪些要申请，先被拦一次才补），此刻没有可用的沙箱时再一行写明；有本地效果的档位另有主目录、附加目录（有才写）与本会话
  // 临时区。会话级、偶尔才变，放在历史之前：受保护的那一行激活时按配置写定，只随配置变
  const protectedLine = toSource(protectedNote(cfg, process.platform));
  caps.contributions.use.contribute('agent:prompt', {
    id: 'environment',
    anchor: 'context',
    build(view) {
      if (!view.sessionId) return null;
      const { tier } = valuesOf(view.sessionId, view);
      const { label, summary } = TIER_TEXTS[tier];
      const head = `档位：${toSource(label)}——${toSource(summary)}`;
      if (TIER_TRAITS[tier].exec === 'none') return head;
      const { home, extraRoots } = dirsOf(view.sessionId);
      const sandboxed = TIER_TRAITS[tier].exec === 'sandbox';
      const missing = sandboxed ? noSandbox() : undefined;
      return [
        head,
        ...(sandboxed ? [protectedLine] : []),
        ...(missing ? [`没有可用的沙箱（${toSource(missing)}）：每条命令都要批准，批了在本机直接执行`] : []),
        `主目录：${home}`,
        ...(extraRoots.length > 0 ? [`附加目录：${extraRoots.join('、')}`] : []),
        `临时区：${sessionTmpOf(tmpDir, view.sessionId)}（一次性的文件放这里，会话删了随之删）`,
      ].join('\n');
    },
  });

  // 有本地效果的档位的当前目录（会话字段，没有时是主目录）随 cd 变，单独一块放在历史之后：放在历史之前的话，一 cd 历史之前的部分
  // 就对不上服务商的前缀缓存
  caps.contributions.use.contribute('agent:prompt', {
    id: 'current-dir',
    anchor: 'turn-context',
    build(view) {
      if (!view.sessionId) return null;
      const { tier } = valuesOf(view.sessionId, view);
      if (TIER_TRAITS[tier].exec === 'none') return null;
      return `当前目录：${sm.getSession(view.sessionId)?.currentDir ?? dirsOf(view.sessionId).home}`;
    },
  });

  /** 会话所在的工作区的目录；聊天窗口与找不到根会话的子会话（没有本地效果）没有 */
  function rootOf(sessionId: string): string | undefined {
    const place = rootedPlace(sessionId);
    const workspace = place && workspaceOf(place);
    return workspace && (workspace.root ?? workspaceDir);
  }

  /** 全局的项目指令：宿主的设置，不经判定。没有、读不了时不带，读不了的记一条 warn */
  async function globalInstructions(): Promise<InstructionFile | undefined> {
    const { content } = caps.storage.use;
    try {
      const text = (await content.readFile(GLOBAL_INSTRUCTIONS, 'utf8')) as string;
      return { path: await content.resolveLocalPath(GLOBAL_INSTRUCTIONS), text };
    } catch (err) {
      if (!isStorageNotFound(err)) logger.use.warn(`读不了全局的 ${GLOBAL_INSTRUCTIONS}，这一份不带:`, err);
      return undefined;
    }
  }

  /** 一块的开头：这一轮给没给过也按它认 */
  const headOf = (path: string) => `项目指令（${path}）：\n`;

  /**
   * 这个会话在 platform 上读得到的指令文件（layers 各层的与它们引用的，全局的给了时在最前），每个文件一块；读不到的（关闭档、指向
   * 读写都要批的）与 given 认出已经给过的不带。signal 中止时以它的原因抛出
   */
  async function instructionBlocks(
    sessionId: string,
    platform: string | undefined,
    layers: readonly string[],
    { given, ...rest }: { global?: InstructionFile; signal?: AbortSignal; given?: (path: string) => boolean },
  ) {
    // 没有要读的层时不去算触及
    if (layers.length === 0) return [];
    const { signal } = rest;
    signal?.throwIfAborted();
    const reaching = reachOf(sessionId, platform ?? 'unknown');
    // 会话的目录里有受保护的链接指到不回话的盘时，算触及要等几秒：按停止的不等
    if (signal) await Promise.race([reaching, once(signal, 'abort')]);
    signal?.throwIfAborted();
    const reachNow = await reaching;
    const readable = async (path: string) => {
      if (given?.(path)) return undefined;
      const real = await realOf(path, lists.platform);
      return judgeReach(reachNow(), { effect: 'read', path: real }).verdict === 'allow' ? real : undefined;
    };
    const found = await projectInstructions(layers, cfg.instructionFiles, readable, userHome, logger.use, rest);
    return found.map(file => (file === rest.global ? `全局指令（${file.path}）：\n` : headOf(file.path)) + file.text);
  }

  // 工作区的会话与它们的子会话在一轮开头带的项目指令，分两块。全局的 AALIS.md（本插件的内容目录里）与项目根往上到用户主目录的
  // 各层放在历史之前，改了文件或档位下一轮才变；项目根往下到当前目录的那几层随 cd 变，另一块放在历史之后：放在历史之前的话，cd
  // 进出放着指令文件的目录时历史之前的部分就对不上服务商的前缀缓存。只在一轮的第一次调用之前交：一轮中间才有的插进已经发过的
  // 里面，之后的都对不上，由下面的钩子接在最后
  const atTurnStart = (
    id: string,
    anchor: PromptContribution['anchor'],
    layersFor: (root: string, sessionId: string) => readonly string[],
    global?: typeof globalInstructions,
  ) => {
    /** 交过的各轮，按这一轮的输入认：一轮里各次组装收到的是同一个数组，插话只往里加；不在回合里的估算每次另给一个 */
    const started = new WeakSet<object>();
    caps.contributions.use.contribute('agent:prompt', {
      id,
      anchor,
      async build({ sessionId, platform, inputs, signal }) {
        if (sessionId === undefined || started.has(inputs)) return null;
        started.add(inputs);
        const root = rootOf(sessionId);
        if (root === undefined) return null;
        const blocks = await instructionBlocks(sessionId, platform, layersFor(root, sessionId), {
          global: await global?.(),
          signal,
        });
        return blocks.length > 0 ? blocks : null;
      },
    });
  };
  // 往上找到用户主目录为止；默认工作区（数据目录可能在一个仓库里）与主目录外面的项目（上级别人写得了）不往上找
  const upTo = (root: string) => {
    const top = root !== workspaceDir && matchesRule({ path: userHome }, root, lists.platform) ? userHome : root;
    return [top, ...layersBelow(top, root)];
  };
  atTurnStart('instructions', 'knowledge', upTo, globalInstructions);
  atTurnStart('dir-instructions', 'turn-context', (root, sessionId) =>
    layersBelow(root, sm.getSession(sessionId)?.currentDir ?? root),
  );

  // 一轮里她用工具碰到的路径，从项目根往下到那里、这一次的消息里还没有的各层，接在最后：已经发过的不动，之后的调用沿用。不落库，
  // 下一轮再碰到时按那时的内容给
  caps.hooks.use.middleware('agent:llm:before', async ({ sessionId, platform, messages, dryRun, signal }, next) => {
    const waiting = sessionId !== undefined && !dryRun && touched.get(sessionId);
    if (waiting) {
      const paths = [...waiting];
      const root = rootOf(sessionId);
      const dirs = new Set(paths.flatMap(path => (root === undefined ? [] : layersBelow(root, path))));
      const given = (path: string) => messages.some(m => m.role === 'system' && m.content?.startsWith(headOf(path)));
      const blocks = await instructionBlocks(sessionId, platform, [...dirs], { given, signal });
      // 看完才去掉这几个：途中这一轮被停下的留着，下一轮补上；途中又碰到的（转到后台的那次调用）下一次给
      for (const path of paths) waiting.delete(path);
      const metadata = { injector: `${lifecycle.use.id}/touched-instructions` };
      messages.push(...blocks.map(content => ({ role: 'system' as const, content, metadata })));
    }
    return next();
  });

  // 看与增删附加目录：在哪个会话里敲，看与改的是它所在场所（工作区或聊天窗口）的那一份，同一个场所里的会话共用。门槛由
  // 执行守卫按声明判（看 2 级起，增删只限 owner），这里不另判。目录是指令名之后的整段原文（raw 参数）：路径里的空白、引号
  // 与反斜杠都是名字的一部分，列出的写法照抄回去就是同一个目录
  const cmds = caps.commands.use;
  cmds.command('dir', t('dirDescription'));
  cmds.command('dir.status', t('dirStatusDescription'), { policy: { level: 2, confirm: false } }).action(argv => {
    const { home, extraRoots } = dirsOf(argv.session.sessionId);
    return extraRoots.length > 0 ? t('dirsListed', { home, extra: extraRoots }) : t('dirsListedNone', { home });
  });
  cmds
    .command('dir.add <path:raw>', t('dirAddDescription'), { policy: { level: 'owner', confirm: false } })
    .argument('path', t('dirArgument'))
    .action(async (argv, given) => {
      const { sessionId } = argv.session;
      // 会话表里没有的会话先按 id 建档，目录记到它所在的场所上（按 id 建出的空记录的场所是默认工作区）
      if (!sm.getSession(sessionId)) await sm.ensureSession(sessionId);
      const place = rootedPlace(sessionId);
      if (!place) throw new TextError(t('dirNoRoot'));
      const check = await service.addDir(place, String(given));
      return 'refusal' in check ? check.refusal : t('dirAdded', { path: check.path });
    });
  cmds
    .command('dir.rm <path:raw>', t('dirRmDescription'), { policy: { level: 'owner', confirm: false } })
    .argument('path', t('dirArgument'))
    .action(async (argv, given) => {
      // 找不到根会话的没有附加目录
      const place = rootedPlace(argv.session.sessionId);
      const removed = place === undefined ? undefined : await service.removeDir(place, String(given));
      return removed === undefined ? t('dirNotListed', { path: String(given) }) : t('dirRemoved', { path: removed });
    });

  // 看与改敲它的那个会话的档位。改的是它自己那一层，交给会话设置按指令那一轮的人写（与 /session.set 写这一项是同一份：值的
  // 认法、项的门槛与回执都是它的），这里不判谁能改
  cmds
    .command('mode [tier:string]', t('modeDescription'), { policy: { level: 1, confirm: false } })
    .argument('tier', t('modeArgument'))
    .action(async (argv, given) => {
      const { sessionId, platform, people } = argv.session;
      if (given === undefined) {
        const now = valuesOf(sessionId, { platform }).tier;
        const missing = noSandbox();
        return textLines([
          t('modeCurrent', { tier: TIER_TEXTS[now].label }),
          ...ACCESS_TIERS.map(tier => t('modeTier', { name: tier, ...TIER_TEXTS[tier] })),
          ...(missing ? [t('modeNoSandbox', { reason: missing, tiers: sandboxTiers })] : []),
          t('modeHint', { prefix: cmds.prefix }),
        ]);
      }
      const item = `${lifecycle.use.id}/tier`;
      return (await caps.sessionSettings.use.setAs(people, sessionId, item, String(given))).text;
    });

  // 让她在项目根写 AALIS.md：以敲它的人的身份在这个会话里起一轮带说明的输入（不带来源，与人亲手发的一样，写它要申请时出卡），
  // 写不写、怎么写照判定。注入的指令起不了：那一轮没有敲它的人。判定写它直接拒的（关闭档、要人批时直接拒绝等）不起，回判定的原因
  cmds.command('init', t('initDescription'), { policy: { level: 'owner', confirm: false } }).action(async argv => {
    const { sessionId, platform, userId, sessionType } = argv.session;
    const root = rootOf(sessionId);
    if (root === undefined || root === workspaceDir) return t('initNotProject');
    if (userId === undefined) return t('initNeedsPerson');
    const file = join(root, 'AALIS.md');
    const write = { effect: 'write', path: await realOf(file, lists.platform) } as const;
    const decision = judgeReach((await reachOf(sessionId, platform))(), write);
    if (decision.verdict === 'deny')
      return decision.rule === 'no-local-effect'
        ? t('initOff')
        : t('initDenied', { reason: refusalOf(decision, noSandbox()) });
    // 不等这一轮：注入的这一条要等敲 /init 的那条入站处理完才交给 agent，在这里等它就互相等住了
    caps.gateway.use
      .ingressMessage({ content: initPrompt(file), sessionId, platform, userId, ...(sessionType && { sessionType }) })
      .catch(err => logger.use.warn('/init 没能起这一轮:', err));
    return t('initStarted', { root });
  });

  // 「系统沙箱」诊断由触及登记：没有插件提供沙箱时也报
  caps.doctor.use.registerCheck({
    id: SANDBOX_CHECK,
    category: 'env',
    run() {
      const missing = noSandbox();
      return missing
        ? {
            id: SANDBOX_CHECK,
            category: 'env',
            level: 'warn',
            message: t('checkNoSandbox', { reason: missing }),
            detail: t('checkNoSandboxDetail', { tiers: sandboxTiers }),
          }
        : { id: SANDBOX_CHECK, category: 'env', level: 'ok', message: t('checkSandbox') };
    },
  });

  /**
   * 删本会话临时区，删会话与清扫都经它：经存储的 tmp 根删，与文件工具的删除同一份实现；不在的不算错，删不掉的拒绝，由调用方
   * 记 warn。删着的登记进 deleting，落定（删完或删不掉）时去掉。这个会话的临时区已在删时不另删一次，交回在删的那一次：两次叠着删，
   * 登记只记得住一次，签发凭据与停下等不到另一次，它删完时连这一轮新建的临时区一起删掉
   */
  const removeTmp = (sessionId: string): Promise<void> => {
    const pending = deleting.get(sessionId);
    if (pending) return pending;
    const done = caps.storage.use
      .delete(sessionTmpUri(sessionId))
      .catch(err => {
        if (!isStorageNotFound(err)) throw err;
      })
      .finally(() => deleting.delete(sessionId));
    deleting.set(sessionId, done);
    return done;
  };

  // 删会话时在后台删它的临时区，不阻塞删会话；删不掉记 warn。取到的环境与客户端报的快照（它是根会话时）一起清掉
  events.use.on('session:deleted', sessionId => {
    snapshots.delete(sessionId);
    touched.delete(sessionId);
    workspaceEnv.drop(sessionId);
    removeTmp(sessionId).catch(err =>
      logger.use.warn(`删不掉会话 ${sessionId} 的临时区 ${sessionTmpOf(tmpDir, sessionId)}:`, err),
    );
  });

  // 清扫在后台排队跑，启动时的那一轮不阻塞激活；停下时不再往下扫
  let sweeping = Promise.resolve();
  const sweep = () => {
    sweeping = sweeping
      .then(() => sweepSessionTmp(tmpDir, lookup, removeTmp, Date.now(), logger.use, lifecycle.use.signal))
      .then(removed => {
        if (removed.length > 0) logger.use.debug(`清掉 ${removed.length} 个会话的临时区`);
      })
      .catch(err => logger.use.warn('清扫本会话临时区失败:', err));
  };
  sweep();
  const sweepTimer = setInterval(sweep, SWEEP_EVERY_MS);
  sweepTimer.unref();

  lifecycle.use.onDispose(async () => {
    clearInterval(sweepTimer);
    await Promise.allSettled([sweeping, ...deleting.values()]);
  });

  caps.provide.use(reach, service);
}
