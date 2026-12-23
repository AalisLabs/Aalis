// biome-ignore lint/style/noRestrictedImports: 进程退出时只跑得了同步的函数：退出时删目录锁
import { readFileSync, rmSync } from 'node:fs';
// biome-ignore lint/style/noRestrictedImports: 宿主的安装集不在存储根里：目录锁要硬链接与改名，package.json 与锁文件的快照和还原要原始字节、权限位与真实路径
import * as nodeFs from 'node:fs/promises';
import { win32 } from 'node:path';
import { failureText, servicesBySeat, unmetDependencies } from '@aalis/api-doctor';
import { hostPaths } from '@aalis/api-host-paths';
import { network } from '@aalis/api-network';
import {
  type InstallResult,
  type PackageManagerService,
  packageManager,
  type UninstallOptions,
  type UpdateResult,
  type UpdateTarget,
} from '@aalis/api-package-manager';
import { type ExecResult, type ProcessService, processService } from '@aalis/api-process';
import type {} from '@aalis/api-webui'; // 加载插件定义的 subsystem 字段声明
import {
  type BoundOf,
  declaresPlugin,
  definePlugin,
  hostConfig,
  hostRestart,
  lifecycle,
  liveSeats,
  logger,
  optional,
  type PluginStatusEntry,
  pluginSource,
  pluginsService,
  provide,
  type RestartRollback,
  services,
} from '@aalis/core';
import { isTextError, TextError, type TextRef, textClauses, textOf, toSource } from '@aalis/schema-i18n';
import { classifyDepSpec, compareVersions, type DepOrigin, isRegistryDep, isUpgrade } from '@aalis/util-dep-spec';
import { t } from './texts.js';

// ===== 实现 =====

/** 短命令（npm view、npm config 等）的超时。 */
const QUICK_TIMEOUT_MS = 120_000;
/**
 * 安装类命令的超时。`npm install` 要装全依赖树并跑依赖的安装脚本（比如 plugin-tool-browser
 * 依赖的 puppeteer 安装时要下载 Chrome），快机快网下已达 95 秒量级，而超时行为是 SIGKILL——留足余量，
 * 否则会在半装状态下被杀。
 */
const INSTALL_TIMEOUT_MS = 600_000;
const INSTALL_FLAGS = ['--save', '--no-audit', '--no-fund'];
const MANIFEST = 'package.json';
const PROJECT_FILES = [MANIFEST, 'package-lock.json', 'npm-shrinkwrap.json'];
/**
 * 压掉 `legacy-peer-deps` 的环境变量。用户或项目 `.npmrc` 里的 `legacy-peer-deps=true`（React
 * 生态常见的 workaround）会让 npm 对 peer 不满足**完全不报**，安装与更新预检的 peer 护栏就此
 * 静默失效。环境变量优先于项目根的 `.npmrc`（install-chain 里有真 npm 用例）。
 */
const STRICT_PEERS_ENV = { npm_config_legacy_peer_deps: 'false' };

/** 候选文件与还原用的临时文件：独占创建，换上之前只有自己能读写 */
const EXCLUSIVE = { flag: 'wx', mode: 0o600 } as const;
/** Windows 上改名、删除遇占用时的尝试次数上限，间隔逐次加 100 毫秒，合计 4.5 秒：停机时也要还原完，而停机默认只等 30 秒 */
const LOCKED_ATTEMPTS = 10;

/** npm 到了时限还没做完、被停下；message 与别的失败一样是整段输出 */
class TimedOut extends Error {
  constructor(
    output: string,
    readonly minutes: number,
  ) {
    super(output);
  }
}

/**
 * 安装与更新前检查根依赖中的 `workspace:` 协议，npm 无法解析该协议。
 */
export function hasWorkspaceProtocol(pkgJson: Record<string, unknown> | undefined): boolean {
  if (!pkgJson) return false;
  for (const field of ['dependencies', 'devDependencies', 'optionalDependencies']) {
    const block = pkgJson[field];
    if (!block || typeof block !== 'object') continue;
    for (const v of Object.values(block as Record<string, unknown>)) {
      if (typeof v === 'string' && classifyDepSpec(v) === 'workspace') return true;
    }
  }
  return false;
}

/**
 * 包类型是否归市场装卸：插件（判据同 {@link declaresPlugin}）与客户端（`aalis-interface`）
 * 归市场管，返回 `undefined`；其余按类型关键词返回种类码（没有类型关键词的是 other），拒绝时显示 KIND_NAMES 里的名字。
 * 装与卸共用这一份判据，免得两处各写一份、改了一处漏了另一处。
 * 纯函数，便于单测。
 */
export function nonMarketKind(keywords: unknown): 'core' | 'runtime' | 'api' | 'schema' | 'util' | 'other' | undefined {
  const kw: unknown[] = Array.isArray(keywords) ? keywords : [];
  if (declaresPlugin({ keywords: kw }) || kw.includes('aalis-interface')) return undefined;
  if (kw.includes('aalis-core')) return 'core';
  if (kw.includes('aalis-runtime')) return 'runtime';
  if (kw.includes('aalis-api')) return 'api';
  if (kw.includes('aalis-schema')) return 'schema';
  if (kw.includes('aalis-util')) return 'util';
  return 'other';
}

/** 不归市场装卸的包种类给人看的名字 */
const KIND_NAMES: Readonly<Record<NonNullable<ReturnType<typeof nonMarketKind>>, TextRef>> = {
  core: t('kindCore'),
  runtime: t('kindRuntime'),
  api: t('kindApi'),
  schema: t('kindSchema'),
  util: t('kindUtil'),
  other: t('kindOther'),
};

/** 服务依赖者闸读的插件状态：谁 required 什么，以及 pending 的目标是缺还是在等（api-doctor 的共享判据） */
type ServiceStatus = Pick<PluginStatusEntry, 'name' | 'instanceId' | 'state' | 'failure' | 'uses'>;

/** 服务依赖者闸读的服务登记：当前有提供者的服务名与各条登记的登记方（core 的 services，同 api-doctor 的 servicesBySeat） */
type ServiceRegistry = Parameters<typeof servicesBySeat>[0];

/**
 * 找出「卸载 target 会断其服务依赖」的插件：target 正在提供或马上就提供的某服务 S 没有别的登记方在提供，且有别的插件 required
 * 依赖 S（uses 里未包 optional）→ 这些插件会被打断。卸载连同 target 的全部实例一起卸下，所以按同名的每个实例判。
 * 正在提供的看服务的登记：登记方是 target 的某个实例。马上就提供的看包清单（`declared`，按插件名问）：target 有实例在激活、
 * 正在关（还没定下来，关完可能再起，与在激活同样对待），或 pending 而只是在等（按 api-doctor 的共享判据不缺什么，它要的在启动，
 * 启动后就提供）时，它声明的服务都算；disabled、error、pending 而缺服务与在运行却没登记的，它声明的不算。别的提供者只算此刻
 * 登记着的（宿主的根或别的插件实例，替代得是确定的）。两边的登记都只认 core 的 `liveSeats` 给的登记方，与判缺同一条：
 * 正在关、条目还没撤回的不算。已停用（disabled / disposed）的依赖者不算，正在关的照算。纯函数，便于单测。
 */
export function findServiceDependents(
  targetName: string,
  status: ReadonlyArray<ServiceStatus>,
  registry: ServiceRegistry,
  declared: (pluginName: string) => readonly string[],
): string[] {
  const targets = new Set(status.filter(p => p.name === targetName).map(p => p.instanceId));
  const providedByTarget = new Set<string>();
  const providedByOthers = new Set<string>();
  const bySeat = servicesBySeat(registry);
  const live = liveSeats(status);
  for (const [seat, counts] of bySeat) {
    if (!live.has(seat)) continue;
    for (const name of counts.keys()) (targets.has(seat) ? providedByTarget : providedByOthers).add(name);
  }
  const unmet = unmetDependencies(status, bySeat, declared);
  const starting = status.some(
    p =>
      targets.has(p.instanceId) &&
      (p.state === 'activating' ||
        p.state === 'deactivating' ||
        (p.state === 'pending' && unmet.get(p.instanceId)?.lacking.length === 0)),
  );
  if (starting) {
    for (const svc of declared(targetName)) providedByTarget.add(svc);
  }
  const dependents = new Set<string>();
  for (const svc of providedByTarget) {
    if (providedByOthers.has(svc)) continue; // 还有别的登记方在提供，删了不致命
    for (const p of status) {
      if (
        p.name !== targetName &&
        p.state !== 'disabled' &&
        p.state !== 'disposed' &&
        p.uses.some(use => use.kind === 'required' && use.service === svc)
      ) {
        dependents.add(p.name);
      }
    }
  }
  return [...dependents];
}

/**
 * 交给 npm 的 argv 里的包名（可选 scope，不含版本）与版本，spec = 包名(@版本)?。
 *
 * 两段的首字符**都**必须是字母数字。spec 最终作为一个 argv 传给 npm，而 npm 会：
 *   - 把以 `-` 开头的 token 当命令行标志（`--force`、`--ignore-scripts` 都是 npm 上真实存在的可发布包名）；
 *   - 把 `.` / `..` / `./x` 当本地目录 spec —— **`foo@.` 与 `@a/b@..` 同样是目录 spec**，
 *     只锚名段挡不住；实测这条能让 npm 转去打包宿主工作目录并执行其 prepack/prepare 生命周期脚本。
 * 两段各自锚住首字符，即封死目录 spec 与标志注入两条面。版本只含字母数字与 `.` `-` `+`：版本号（可带预发布与
 * 构建元数据）与 dist-tag，`^`、`~`、`>=` 这类带运算符的范围与路径都不收。
 */
const PKG_NAME_RE = /^(@[a-z0-9][a-z0-9\-_.]*\/)?[a-z0-9][a-z0-9\-_.]*$/i;
const VERSION_RE = /^[a-z0-9][a-z0-9.\-+]*$/i;

/**
 * 校验单个包 spec（包名，可带 `@版本`），合法返回 `undefined`、非法返回可读理由。
 *
 * 装卸与更新（buildUpdateSpecs）共用 argv 中包名和版本的校验规则。
 * URL 路径段另有一份不含版本段的（webui-server 的 depgraph 端点，见那里的注释），两者挡的东西不同。
 * 纯函数，便于单测。
 */
export function validatePackageSpec(spec: string): TextRef | undefined {
  if (spec.length === 0) return t('emptyName');
  // 包名里的 @ 只能是开头的 scope：开头之后还有 @，最后一个就是版本的分隔
  const at = spec.lastIndexOf('@');
  const valid =
    at > 0 ? PKG_NAME_RE.test(spec.slice(0, at)) && VERSION_RE.test(spec.slice(at + 1)) : PKG_NAME_RE.test(spec);
  return valid ? undefined : t('badName', { name: JSON.stringify(spec) });
}

/**
 * 起 npm 的命令。Windows 上的 npm 是 npm.cmd：不经 cmd 起不来，经 cmd 起又会把参数里的 `&`、`^`、`%` 重新解释一遍。所以直接用
 * 当前的 Node 跑 npm 自己的入口脚本，参数逐个原样交到。官方安装包与各版本管理器都把 npm 放在 Node 旁边的 node_modules 里：先看
 * Node 所在的目录，再按先后看 PATH 里的各目录，取第一个有的。交给宿主的回滚命令也由这里给，宿主同样不经 cmd 起它
 */
export async function npmCommand(
  args: string[],
  { fs, platform, execPath, npmEnv }: Pick<PackageManagerDeps, 'fs' | 'platform' | 'execPath' | 'npmEnv'>,
): Promise<{ cmd: string; args: string[] }> {
  if (platform !== 'win32') return { cmd: 'npm', args };
  const nodeDir = win32.dirname(execPath);
  // Windows 的环境变量名不分大小写；PATH 里的空项（多出来的分号）不是目录
  const path = Object.entries(npmEnv()).find(([name]) => name.toUpperCase() === 'PATH')?.[1] ?? '';
  for (const dir of [nodeDir, ...path.split(';').filter(Boolean)]) {
    const cli = `${dir}/node_modules/npm/bin/npm-cli.js`;
    try {
      await fs.access(cli);
      return { cmd: execPath, args: [cli, ...args] };
    } catch {
      // PATH 里的目录可能已不在、读不了：接着看下一个
    }
  }
  throw new TextError(t('npmNotFound', { dir: nodeDir }));
}

/**
 * 写给人看的 npm 命令，照着贴进终端就能跑：起 npm 用的那一份在 Windows 上是两个可能带空格的路径。@ 开头的加引号：作用域里带点的，
 * PowerShell 当成展开变量，整条不执行
 */
const npmText = (args: readonly string[]) =>
  ['npm', ...args.map(arg => (arg.startsWith('@') ? `"${arg}"` : arg))].join(' ');

// ===== 插件入口 =====

const uses = {
  proc: processService,
  /** npm 子进程的代理变量按本实例的出口给 */
  network,
  paths: hostPaths,
  lifecycle,
  logger,
  provide,
  services,
  /** 更新成功之后请宿主重启接管；宿主不提供重启时包照常装好、回执写明不会自动重启 */
  restart: optional(hostRestart),
  plugins: pluginsService,
  hostConfig: optional(hostConfig),
  source: optional(pluginSource),
};
type Caps = BoundOf<typeof uses>;

async function createService(caps: Caps): Promise<PackageManagerService> {
  const log = caps.logger.use;

  const { ready, settled, ...service } = createPackageManager({
    fs: nodeFs,
    platform: process.platform,
    execPath: process.execPath,
    proc: caps.proc.use,
    log: log,
    signal: caps.lifecycle.use.signal,
    npmEnv: () => caps.network.use.childEnv(process.env),
    // 装到宿主的安装集：与插件加载器读的是同一份 package.json，否则装了永远不加载
    projectRoot: () => caps.paths.use.app,
    // 宿主不提供插件来源（打包宿主）时视同本次没有新插件
    rescanPlugins: async () => (await (caps.source.present ? caps.source.use.rescan() : undefined)) ?? [],
    definition: name => caps.plugins.use.getPlugin(name)?.definition,
    // 宿主不提供插件来源时没有经它登记的插件：已登记的同名插件一律不是这次装的包
    loaded: name => caps.source.present && caps.source.use.loaded(name),
    loadFailure: name => (caps.source.present ? caps.source.use.loadFailure(name) : undefined),
    reloadPlugin: async name => (caps.source.present ? await caps.source.use.reload?.(name) : undefined) ?? false,
    // 与发现驱动跳过声明了已登记插件名的包同一判据：看主实例
    isPluginRegistered: name => caps.plugins.use.getPlugin(name) !== undefined,
    pluginStatus: () => caps.plugins.use.getStatus(),
    services: caps.services.use,
    // 宿主不提供插件来源、或插件来源读不到这个包的包清单时认不出它的声明，只按此刻的登记判
    declaredProvides: name => (caps.source.present ? caps.source.use.declaredProvides(name) : undefined) ?? [],
    // 重启，带回滚凭据时由宿主在「新实例 ready 前夭折」时消费——触发者与执行者同为宿主进程，全程内存不落盘。
    restartApp: rollback => caps.restart.use.restart({ rollback }),
    removeAtExit: (path, content) => {
      process.once('exit', () => {
        let owner = content;
        try {
          owner = readFileSync(path, 'utf8');
        } catch {
          // 读不到的照删，同 release
        }
        try {
          if (owner === content) rmSync(path);
        } catch {
          // 已经不在；或删不掉，留给下一次按进程号回收
        }
      });
    },
    // 市场依赖的前端、服务端和装卸服务各取 inspect 返回的首个提供者。contextId 是完整包名，保留作用域。
    recoveryChannelProviders: () => [
      ...new Set(
        ['webui-client', 'webui-server', packageManager.name].flatMap(service => {
          const id = caps.services.use.inspect(service)[0]?.contextId;
          return id ? [id] : [];
        }),
      ),
    ],

    // 彻底卸载会移除登记，停用仍保留登记。
    unloadPlugin: name => {
      caps.plugins.use.unload(name);
    },
    // 文档没有改动时不保存：没东西要写，也就不该因配置文件的状况报失败
    cleanupConfig: async (instanceIds, removeConfig) => {
      if (!caps.hostConfig.present) return 'noDocument';
      const doc = caps.hostConfig.use;
      const { plugins, disabledPlugins = [] } = doc.getAll();
      const name = instanceIds[0].split(':')[0];
      const ids = new Set(instanceIds);
      for (const id of [...Object.keys(plugins), ...disabledPlugins]) {
        if (id === name || id.startsWith(`${name}:`)) ids.add(id);
      }
      const touched = [...ids].filter(id => doc.isPluginDisabled(id) || (removeConfig && Object.hasOwn(plugins, id)));
      if (touched.length === 0) return;
      for (const id of touched) {
        doc.setPluginEnabled(id, true);
        if (removeConfig) doc.removePluginConfig(id);
      }
      await doc.save();
    },
  });
  // core 等本实例关完才启动同一 id 的新实例，避免两个实例同时写入项目文件。
  caps.lifecycle.use.onDispose(settled, '等在途的 npm 退出，被打断的还原 package.json 与锁文件');
  await ready;
  return service;
}

/** install/uninstall 的显式依赖（从服务选择解耦，便于集成测试） */
export interface PackageManagerDeps {
  /** 安装集在存储根之外，直接用 node:fs/promises 读写 */
  fs: Pick<
    typeof nodeFs,
    | 'access'
    | 'chmod'
    | 'copyFile'
    | 'link'
    | 'readFile'
    | 'readlink'
    | 'realpath'
    | 'rename'
    | 'rm'
    | 'stat'
    | 'writeFile'
  >;
  /** 操作系统（`process.platform`）与当前 Node 的可执行文件（`process.execPath`）：Windows 上起 npm 的办法不同，见 {@link npmCommand} */
  platform: NodeJS.Platform;
  execPath: string;
  proc: Pick<ProcessService, 'execFile' | 'makeTempDir'>;
  log: { info(msg: string): void; warn(msg: string): void; error(msg: string): void };
  /**
   * 本插件这次激活的中止信号：停用、重启与停机时断开，交给 npm，打断在途的操作。断开之后不再受理新操作
   */
  signal: AbortSignal;
  /**
   * 起 npm 用的整份环境：宿主环境去掉继承来的代理变量，经代理出口时写上出口的代理地址（网络服务的 childEnv，按本实例的出口）
   */
  npmEnv(): Record<string, string | undefined>;
  /** 安装集目录的绝对路径（宿主 host-paths 的 `app`）：根 package.json 读取、npm 的 cwd。 */
  projectRoot(): string;
  /** 让宿主重新发现插件（插件来源的 `rescan`）：返回时新登记的各自这一次初始化已落定，缺 required 服务的留在 pending */
  rescanPlugins(): Promise<string[]>;
  /**
   * 以这个插件名登记的主实例是不是经插件来源加载的（插件来源的 `loaded`）；没有登记或不是经插件来源登记的为 false。
   *
   * 这是判定「本次安装是否就位」的**唯一正确判据**：此刻注册表里的这个插件是从目标包加载的。不能用 `rescanPlugins()` 的返回值：
   * 它是全局副作用的产物——宿主的 rescan 对已注册插件直接跳过，返回的是「本次扫描新
   * 加载的**全部**插件」，与本次目标无对应关系。用它会在两个场景下给出错误结论：
   * 重装已注册插件时恒返回空（误报失败）；两个安装并发时先执行完毕的那个会把对方的结果
   * 一并算作自己的（谎报），后跑的则拿到空数组（误报失败）。也不能只看插件名已登记：名字被宿主直接登记的插件占着时，
   * 发现驱动跳过目标包，注册表里那个插件不是它。
   *
   * 插件名即包名，传入的就是 npm 包名。
   */
  loaded(name: string): boolean;
  /** 当前登记的定义对象。重载包管理服务不会替换其他插件的定义。 */
  definition(name: string): object | undefined;
  /** 名为 name 的包上一次导入没成的原因（插件来源的 `loadFailure`）；宿主不提供插件来源、或没记下原因时为 undefined */
  loadFailure(name: string): string | TextRef | undefined;
  /**
   * 经插件来源的 reload 让名为 name 的包在册的各实例换上新代码，全部换上为 true；宿主不提供插件来源或不能重新导入代码时为
   * false
   */
  reloadPlugin(name: string): Promise<boolean>;
  /** 以这个插件名登记的主实例此刻是否在注册表里：不是从目标包加载的，就是插件名被占着、目标包被跳过 */
  isPluginRegistered(name: string): boolean;
  /** 运行时插件状态，供服务依赖者判定（{@link findServiceDependents}）、装后回执（按主实例状态说明）与卸载时按定义 name 找全部实例。 */
  pluginStatus(): ReadonlyArray<ServiceStatus>;
  /** 服务的登记（core 的 `services`，含宿主在根上提供的），服务依赖者判定用 */
  services: ServiceRegistry;
  /** 名为 name 的插件包在包清单里声明要提供的服务（插件来源的 `declaredProvides`），服务依赖者判定用 */
  declaredProvides(name: string): readonly string[];
  /** 发起彻底卸载插件（dispose + 从注册表移除），不等它关完 */
  unloadPlugin(name: string): void;
  /**
   * 当前**承载撤销通道**的服务提供者包名列表（去重）。卸掉其中任何一个，用户就只能开
   * shell 恢复——与内核/宿主同一条判据。见 uninstallOne 的闸一之二。
   */
  recoveryChannelProviders(): string[];
  /**
   * 卸载后整理配置文档并落盘：清掉这些实例的停用标记（否则重装时带着上次的停用态登记）；removeConfig 时再删它们的配置段，
   * 落盘后只有这些段引用的密钥由宿主一并删掉。落盘失败以拒绝传出。宿主不提供配置文档时什么都不做
   */
  cleanupConfig(instanceIds: string[], removeConfig: boolean): Promise<'noDocument' | undefined>;
  /**
   * 重启进程，带回滚凭据时一并交付（新实例启动失败时由宿主消费）。宿主不提供重启（host-restart 缺席）或应用已开始停机时同步抛错。
   */
  restartApp(rollback?: RestartRollback): void;
  /** 本进程退出时删掉 path，那时内容仍是 content 才删 */
  removeAtExit(path: string, content: string): void;
}

/** 读文本文件；不存在或读失败为 undefined */
async function readText(fs: PackageManagerDeps['fs'], path: string): Promise<string | undefined> {
  try {
    return new TextDecoder().decode(await fs.readFile(path));
  } catch {
    return undefined;
  }
}

/** 解析 JSON 文本；没有文本或解析失败为 undefined */
function parseJson(text: string | undefined): Record<string, unknown> | undefined {
  if (text === undefined) return undefined;
  try {
    return JSON.parse(text) as Record<string, unknown>;
  } catch {
    return undefined;
  }
}

/** `@scope/foo@1.2.3` → `@scope/foo`（剥掉版本后缀，保留 scope）。 */
export function stripVersion(spec: string): string {
  const at = spec.lastIndexOf('@');
  return at > 0 ? spec.slice(0, at) : spec;
}

/**
 * 读 npm 的隐藏锁 `node_modules/.package-lock.json`，得到「此刻树上装的是哪些版本」。
 *
 * 这是 npm 自己维护的、对**实际 node_modules 树**的记录，比 package.json 的范围声明精确，
 * 也比逐个读 `node_modules/<name>/package.json` 便宜（一次读盘拿全树）。
 *
 * 以相对安装路径区分同一包的不同副本。每棵树分别记录依赖声明和实际嵌套路径，以识别目标新增、去掉的依赖。
 *
 * 文件不存在（pnpm/yarn 装的工程，它们不写这个文件）或坏 JSON 时返回空 Map，调用方退化为
 * 「只钉被点名的包」——不如全树精确，但不会更糟。
 */
async function readInstalledTree(fs: PackageManagerDeps['fs'], root: string, dependencies: Set<string>) {
  const out = new Map<string, string>();
  const text = await readText(fs, `${root}/node_modules/.package-lock.json`);
  if (text === undefined) return out;
  try {
    const parsed = JSON.parse(text);
    for (const [path, entry] of Object.entries<{
      version: string;
      dependencies?: Record<string, string>;
      optionalDependencies?: Record<string, string>;
      peerDependencies?: Record<string, string>;
    }>(parsed.packages ?? {})) {
      if (!path.startsWith('node_modules/')) continue;
      const name = path.slice('node_modules/'.length);
      if (typeof entry?.version !== 'string') continue;
      out.set(name, entry.version);
      if (name.includes('/node_modules/')) dependencies.add(name);
      for (const group of [entry.dependencies, entry.optionalDependencies, entry.peerDependencies]) {
        if (!group) continue;
        for (const dep of Object.keys(group)) dependencies.add(`${name}/node_modules/${dep}`);
      }
    }
  } catch {
    /* 坏 JSON：当作读不到 */
  }
  return out;
}

// 从包所在目录逐级向上找同名副本，作用域名中的斜杠属于包名。
function resolvedVersion(tree: Map<string, string>, path: string) {
  const parts = path.split('/node_modules/');
  let version = tree.get(path);
  while (version === undefined && parts.length > 1) {
    parts.splice(-2, 1);
    version = tree.get(parts.join('/node_modules/'));
  }
  return version;
}

/**
 * 校验一批更新目标，产出可直接交给 npm 的 `name@version` spec。
 *
 * 拒绝而非净化：这些值最终作为独立 argv 交给 npm，任何一条可疑就整批停下，
 * 不猜用户意图。纯函数，便于单测。
 */
export function buildUpdateSpecs(
  targets: readonly UpdateTarget[],
): { specs: string[]; error?: undefined } | { specs?: undefined; error: TextRef } {
  if (targets.length === 0) return { error: t('noTargets') };
  const specs: string[] = [];
  const seen = new Set<string>();
  for (const { name, version } of targets) {
    if (!PKG_NAME_RE.test(name)) return { error: t('badName', { name: JSON.stringify(name) }) };
    if (!VERSION_RE.test(version)) return { error: t('badVersion', { name, version: JSON.stringify(version) }) };
    // 同名多版本会让 npm 取最后一个，静默丢弃前面的选择——宁可让用户重选。
    if (seen.has(name)) return { error: t('duplicateTarget', { name }) };
    seen.add(name);
    specs.push(`${name}@${version}`);
  }
  return { specs };
}

function cleanNpmLine(line: string): string {
  return line.replace(/^npm (ERR!|error|warn)\s*/i, '').trim();
}

/**
 * 从 npm 的失败输出里摘出冲突要点，供前端直接展示。保留根项目的声明行（`… from the root project`），看得出冲突由
 * 哪条根依赖引起；完整报告的路径行（`…-eresolve-report.txt`）随不分大小写的 ERESOLVE 一并保留。纯函数，便于单测。
 */
export function extractPeerConflicts(output: string): string[] {
  const lines = output.split('\n');
  const picked = lines.filter(l =>
    /ERESOLVE|peer |Conflicting peer|Found:|Could not resolve|from the root project/i.test(l),
  );
  return picked.map(cleanNpmLine);
}

// peer 警告也可能带 ERESOLVE，只有失败码能确认冲突。
const NPM_PEER_FAILURE = /^npm (?:error|ERR!) code ERESOLVE$/m;

/**
 * npm 失败的几类与给用户看的一句（原因与修法）。浏览器下载与原生编译先于网络认：它们的输出里也可能带网络错误码，但修法
 * 不同
 */
const NPM_FAILURES: Array<{
  match: RegExp;
  describe(output: string, found: RegExpExecArray): TextRef;
}> = [
  { match: /\bENOSPC\b/, describe: () => t('npmDisk') },
  { match: /\bEACCES\b/, describe: () => t('npmPermission') },
  {
    // 只认失败码：别的原因没装成时，npm 收尾的告警里也会有 EPERM
    match: /^npm (?:error|ERR!) code (EPERM|EBUSY)$/m,
    describe: (output, [, code]) => {
      const path = /^npm (?:error|ERR!) path (.+)$/m.exec(output)?.[1];
      return t('npmFileLocked', { code, path: path ?? t('npmSomeFile') });
    },
  },
  {
    match: /\bEBADPLATFORM\b/,
    describe: output => {
      const pkg = /Unsupported platform for (\S+?)@\d/.exec(output)?.[1];
      return pkg === undefined ? t('npmPlatformUnknown') : t('npmPlatform', { pkg });
    },
  },
  {
    match: NPM_PEER_FAILURE,
    describe: output => t('npmPeer', { conflicts: textClauses(extractPeerConflicts(output)) }),
  },
  {
    match: /Failed to set up (?:chrome|chrome-headless-shell|firefox)\b|node_modules[\\/]puppeteer\s*$/m,
    describe: () => t('npmBrowser'),
  },
  {
    match: /^npm (?:error|ERR!) .*(?:gyp ERR!|node-gyp|prebuild-install)/m,
    describe: output => {
      const pkg = /^npm (?:error|ERR!) path .*node_modules[\\/]((?:@[^\\/\s]+[\\/])?[^\\/\s]+)\s*$/m
        .exec(output)?.[1]
        .replace('\\', '/');
      return pkg === undefined ? t('npmNativeUnknown') : t('npmNative', { pkg });
    },
  },
  {
    match: /\b(E404|ETARGET)\b/,
    // 镜像源同步有延迟，刚发布的版本可能还没有
    describe: (_output, [, code]) => t('npmMissing', { code }),
  },
  {
    // FETCH_ERROR 也用在回应不合格式（如回了网页）等源连得上的错上，只认等不到回应的那一种
    match:
      /\b(ENOTFOUND|ETIMEDOUT|ECONNRESET|ECONNREFUSED|EAI_AGAIN|EIDLETIMEOUT|FETCH_ERROR(?=[\s\S]*network timeout at:))\b/,
    describe: (_output, [, code]) => t('npmNetwork', { code, fix: t('npmNetworkFix') }),
  },
];

/**
 * 把 npm 的失败输出归成一句给用户看的话：认得出的写原因与修法，认不出的写 npm 的最后一条报错，并指向日志与排障页。
 * 整段输出由调用方记进日志，回执与提示里只放这一句。纯函数，便于单测。
 */
export function describeNpmFailure(output: string): TextRef {
  for (const failure of NPM_FAILURES) {
    const found = failure.match.exec(output);
    if (found) return failure.describe(output, found);
  }
  const errors = output
    .split('\n')
    .map(line => /^npm (?:error|ERR!)\s*(.*)$/.exec(line.trim())?.[1])
    .filter((line): line is string => !!line && !line.startsWith('A complete log of this run'));
  const last = errors.at(-1) ?? output.trim().split('\n').at(-1)!.trim();
  return t('npmOther', { error: last });
}

/** 一条 npm 失败时给用户看的一句：到了时限被停下的写等了几分钟与连不上源的修法，别的按输出归类 */
function npmFailure(err: unknown, output: string): TextRef {
  if (err instanceof TimedOut) return t('npmTimedOut', { minutes: err.minutes, fix: t('npmNetworkFix') });
  return describeNpmFailure(output);
}

/**
 * 从 **成功**（exit 0）的 dry-run 输出里找出因本次目标而无法满足的 peer 依赖。
 *
 * 为什么不能只靠退出码——已实测（npm 10.9.2）：
 * - 「装一个新包、其 peer 不满足」→ npm 本就 exit 1，`--strict-peer-deps` 无增量价值；
 * - 「**改一个已被别人 peer 依赖的包的版本**」（正是更新 core 的形状）→ npm 把命令行上
 *   显式指定的 spec 当作用户意图，**只打 warn 且 exit 0**，`--strict-peer-deps` 同样不生效，
 *   把目标版本先写进 package.json 再裸装也一样。
 *
 * 而它确实会在 stderr 打出 `peer <name>@"<range>" from <dependent>`。只认**提到本次目标**
 * 的那些行：工程里原有的、与本次无关的未满足 peer 不该阻断更新。
 */
export function findUnmetPeers(output: string, targetNames: readonly string[]): TextRef[] {
  const names = new Set(targetNames);
  // npm 会把同一条 peer 冲突在不同上下文里重复打印，去重后再给用户。
  const out = new Map<string, TextRef>();
  for (const raw of output.split('\n')) {
    const line = cleanNpmLine(raw);
    const m = /^peer\s+(\S+?)@"([^"]+)"\s+from\s+(.+)$/.exec(line);
    if (!m) continue;
    if (!names.has(m[1])) continue;
    out.set(`${m[3]}\0${m[1]}@${m[2]}`, t('needsPeer', { dependent: m[3], peer: `${m[1]}@${m[2]}` }));
  }
  return [...out.values()];
}

type Snapshot = Array<{ path: string; content: Uint8Array; mode: number } | { path: string; content: undefined }>;
const runningVersions = new WeakMap<object, string | null>();

/**
 * 包管理服务的主体，能力组装见 createService。
 * 插件能绕过 HTTP 路由直接调用本服务，装卸与更新的校验和互斥锁都放在服务层。
 */
export function createPackageManager(
  deps: PackageManagerDeps,
): PackageManagerService & { ready: Promise<unknown>; settled(): Promise<void> } {
  const { fs, proc, log, signal } = deps;

  /**
   * 当前占用的操作描述；`null` = 空闲。
   *
   * install / uninstall / update 三者都会改**同一个**根 `package.json`，而 npm 的写法是
   * 「读整份 → 改内存 → 整份写回」。并行时是经典的丢失更新：A 与 B 各自读到同一份旧内容，
   * 后写者整份覆盖，先写者新增的那条依赖消失——包的文件却已经落进 node_modules。而
   * `createNodeModulesPluginLoader` **只遍历根依赖的键、从不扫 node_modules 目录**，
   * 于是那个包永远不会被加载：装成功了，重启后插件不见了，用户无从判断。
   */
  let inflight: TextRef | null = null;
  /** 宿主受理重启后持锁到进程退出，避免停机打断下一次写入。 */
  let terminal = false;
  /** 在途的安装、卸载或更新操作。 */
  let current: Promise<unknown> | undefined;

  /**
   * 占用中直接拒绝，原地重载完成后放开。
   * 本激活已开始关闭时同样拒绝：服务这时已撤回，之前取到它的调用方再进来的请求不再启动 npm。
   */
  async function exclusive<T extends Pick<InstallResult, 'ok' | 'message'>>(
    what: TextRef,
    run: () => Promise<T>,
  ): Promise<T> {
    if (signal.aborted) return { ok: false, message: t('closing') } as T;
    if (inflight) {
      return { ok: false, message: t('busy', { operation: inflight }) } as T;
    }
    inflight = what;
    const running = withDirectoryLock(run).catch(err => ({ ok: false, message: textOf(err) }) as T);
    current = running;
    try {
      return await running;
    } finally {
      current = undefined;
      if (!terminal) inflight = null;
    }
  }

  /**
   * 改名换上与删除。Windows 上杀毒软件会短暂占着刚写的文件，另一个实例也可能正读着目录锁，这两步报 EPERM、EACCES 或 EBUSY：
   * 隔一会儿再试，有次数上限。别的平台上这几种错误不会自己消失，不重试
   */
  async function whileLocked(op: () => Promise<void>): Promise<void> {
    for (let attempt = 1; ; attempt++) {
      try {
        return await op();
      } catch (err) {
        const { code } = err as NodeJS.ErrnoException;
        const locked = deps.platform === 'win32' && (code === 'EPERM' || code === 'EACCES' || code === 'EBUSY');
        if (!locked || attempt >= LOCKED_ATTEMPTS) throw err;
        await new Promise(resolve => setTimeout(resolve, attempt * 100));
      }
    }
  }

  const removeFile = (path: string) => whileLocked(() => fs.rm(path, { force: true }));

  /** 与 path 同一个目录、带随机后缀的名字：写好之后硬链接或改名成 path，要在同一个文件系统里 */
  const temporary = (path: string) => `${path}.${crypto.randomUUID()}`;

  /** 本次开机的标识：Linux 的 boot_id、macOS 的 kern.bootsessionuuid；别的平台与读不到时为空串，回收时只看进程号 */
  async function readBootId(): Promise<string> {
    try {
      if (deps.platform === 'linux') return (await readText(fs, '/proc/sys/kernel/random/boot_id'))?.trim() ?? '';
      if (deps.platform === 'darwin') {
        const { stdout } = await proc.execFile('/usr/sbin/sysctl', ['-n', 'kern.bootsessionuuid'], { timeout: 10_000 });
        return stdout.trim();
      }
    } catch {
      // 读不到同没有这一项的平台
    }
    return '';
  }

  /** 本进程的 pid 命名空间：Linux 上一个容器一个；读不到（别的平台没有它）时为空串 */
  const readPidNamespace = () => fs.readlink('/proc/self/ns/pid').catch(() => '');

  const lockOwner = `${process.pid} ${performance.timeOrigin}`;
  /**
   * 进程号 pid 上跑着的是不是 origin（毫秒时间戳）那时起的持锁进程。Windows 没有开机标识，留下的锁里那个进程号会给别的进程用：
   * 起得比锁里记的晚的不是它（进程先起、再记下启动时间，两者按同一个钟）。问不到时当成是
   */
  async function holds(pid: number, origin: number): Promise<boolean> {
    try {
      process.kill(pid, 0);
    } catch (err) {
      if ((err as NodeJS.ErrnoException).code === 'ESRCH') return false;
    }
    if (deps.platform !== 'win32') return true;
    try {
      const { stdout } = await proc.execFile(
        `${process.env.SystemRoot}\\System32\\WindowsPowerShell\\v1.0\\powershell.exe`,
        [
          '-NoProfile',
          '-NonInteractive',
          '-Command',
          `([DateTimeOffset](Get-CimInstance Win32_Process -Filter 'ProcessId=${pid}').CreationDate).ToUnixTimeMilliseconds()`,
        ],
        { timeout: 10_000 },
      );
      return !(Number(stdout) > origin);
    } catch {
      return true;
    }
  }

  /**
   * 用硬链接独占发布锁：锁一出现内容就是完整的。内容 mine 是进程号、启动时间、本次开机的标识与 pid 命名空间，读不到的那一项空着。
   * 回收时先独占回收权再复核持锁者，避免两个回收者先后删掉对方刚拿到的锁。本进程持锁只按进程号与启动时间认：别的两项可能这次读到、
   * 下次读不到。开机标识与本次不同的锁是重启之前留下的：持锁进程已经不在，锁里的进程号可能被别的活进程占着，不看它。同一次开机里
   * 命名空间与本次不同的是另一个容器写下的：它的进程号在这边对不上，判不了还在不在，当成在。没有进程号的（断电时内容没落盘，留下
   * 空文件）同样是留下的
   */
  async function acquire(path: string, candidate: string, mine: string): Promise<boolean> {
    try {
      await fs.link(candidate, path);
      return true;
    } catch (err) {
      const owner = await readText(fs, path);
      if (owner === undefined) {
        // 锁在而读不到：对方正好放开，或没有权限读
        if ((err as NodeJS.ErrnoException).code === 'EEXIST') return false;
        throw err;
      }
      const [pidText, origin, ownerBoot, ownerNamespace] = owner.split(' ');
      if (`${pidText} ${origin}` === lockOwner) return false;
      const pid = Number(pidText);
      const [, , boot, namespace] = mine.split(' ');
      // 有一边没记的不比
      const differs = (a: string | undefined, b: string) => !!a && !!b && a !== b;
      const rebooted = differs(ownerBoot, boot);
      const elsewhere = differs(ownerNamespace, namespace);
      const named = Number.isSafeInteger(pid) && pid > 0;
      if (named && !rebooted && (elsewhere || (pid !== process.pid && (await holds(pid, Number(origin))))))
        return false;
      const reclaim = `${path}.reclaim`;
      if (!(await acquire(reclaim, candidate, mine))) return false;
      let moved = false;
      try {
        if ((await readText(fs, path)) !== owner) return false;
        await whileLocked(() => fs.rename(reclaim, path));
        moved = true;
        return true;
      } finally {
        if (!moved) await removeFile(reclaim);
      }
    }
  }

  async function withDirectoryLock<T extends Pick<InstallResult, 'ok' | 'message'>>(run: () => Promise<T>): Promise<T> {
    const path = `${deps.projectRoot()}/.aalis-package-manager.lock`;
    const mine = `${lockOwner} ${await readBootId()} ${await readPidNamespace()}`;
    let locked = false;
    try {
      const candidate = temporary(path);
      try {
        await fs.writeFile(candidate, mine, EXCLUSIVE);
        locked = await acquire(path, candidate, mine);
      } finally {
        await removeFile(candidate);
      }
      if (!locked) return { ok: false, message: t('directoryBusy', { path }) } as T;
      if (signal.aborted) return { ok: false, message: t('abortedNoChange') } as T;
      return await run();
    } finally {
      if (locked) await release(path, mine);
    }
  }

  /**
   * 放开目录锁：读到了又不是本进程那份的不删，它已被人手动删掉、又给别的实例拿到；读不到的照删，留下的话本进程之后每次都当成自己还在
   * 装。宿主受理重启后仍可能回滚，留到本进程退出时才删。删不掉只记一条：包已经装卸完，回执照实说
   */
  async function release(path: string, mine: string): Promise<void> {
    if (terminal) return deps.removeAtExit(path, mine);
    try {
      if (((await readText(fs, path)) ?? mine) === mine) await removeFile(path);
    } catch (err) {
      log.warn(`目录锁没有删掉（${err instanceof Error ? err.message : String(err)}）`);
    }
  }

  /**
   * 等 work 落定，本激活一开始关闭就不再等（work 照常往下走）；返回等没等到它落定。清理在等本操作落定（onDispose），rescan
   * 等新登记的插件初始化落定、没有上限，不这样本激活就关不完。等完摘掉监听，不挂在长寿的信号上
   */
  async function untilClosing(work: Promise<unknown>): Promise<boolean> {
    if (signal.aborted) return false;
    let stopWaiting!: () => void;
    const aborted = new Promise<boolean>(resolve => {
      stopWaiting = () => resolve(false);
    });
    signal.addEventListener('abort', stopWaiting, { once: true });
    try {
      return await Promise.race([work.then(() => true), aborted]);
    } finally {
      signal.removeEventListener('abort', stopWaiting);
    }
  }

  /**
   * 起一条 npm：环境是 npmEnv 给的，extraEnv（名字全小写）叠在上面，换掉只差大小写的同名变量：npm 认自己的变量不分大小写，而
   * Windows 上起子进程时这样的几个只留一个。起 npm 的每一处都经这里。npm 的诊断写在 stderr。失败时退出码与信号写在
   * stderr 之后的最后一行：被信号终止时 stderr 里常常只有告警、没有 npm error 行，这时回执取的是最后一行（见
   * describeNpmFailure）。到了 timeout 被停下的抛 {@link TimedOut}
   */
  async function runNpm(
    args: string[],
    cwd: string,
    timeout: number = QUICK_TIMEOUT_MS,
    extraEnv: Record<string, string> = {},
  ): Promise<{ stdout: string; stderr: string }> {
    const command = await npmCommand(args, deps);
    const env = Object.fromEntries(
      Object.entries(deps.npmEnv()).filter(([name]) => !Object.hasOwn(extraEnv, name.toLowerCase())),
    );
    // 进程服务到点只管停，不说是它停的。这里同长、先起算的计时先到点：命令失败时它已到点，就是到了时限被停下的
    const deadline = AbortSignal.timeout(timeout);
    try {
      return await proc.execFile(command.cmd, command.args, {
        cwd,
        timeout,
        signal,
        env: { ...env, ...extraEnv },
      });
    } catch (err) {
      const { result, message } = err as { result?: ExecResult } & Error;
      const output = result?.stderr
        ? `${result.stderr.trimEnd()}\n退出码 ${result.code}${result.signal ? ` (signal ${result.signal})` : ''}`
        : message;
      throw deadline.aborted ? new TimedOut(output, timeout / 60_000) : new Error(output);
    }
  }

  /** 跑一条 npm 命令：失败时整段输出记进日志，抛出的错误只带 {@link npmFailure} 给的原因与修法 */
  async function npm(
    args: string[],
    cwd: string,
    timeout?: number,
    extraEnv?: Record<string, string>,
  ): Promise<string> {
    try {
      return (await runNpm(args, cwd, timeout, extraEnv)).stdout;
    } catch (err) {
      // 随本激活关闭被中止的不算失败：调用方按中止回执。没起 npm 就报的（找不到它）原因已经写明
      if (signal.aborted || isTextError(err)) throw err;
      const output = err instanceof Error ? err.message : String(err);
      log.error(`npm ${args.join(' ')} 失败: ${output}`);
      throw new TextError(npmFailure(err, output));
    }
  }

  /** 安装源查询的缓存：只留成功的结果，失败时清掉，下次调用重查 */
  let registryUrl: Promise<string> | undefined;
  function registry(): Promise<string> {
    if (!registryUrl) {
      // 与 install / update 同一 cwd：项目根的 .npmrc 一并生效
      registryUrl = npm(['config', 'get', 'registry'], deps.projectRoot()).then(out => {
        const url = out.trim().replace(/\/+$/, '');
        if (!/^https?:\/\/\S+$/i.test(url) || !URL.canParse(url)) {
          throw new Error(`npm config get registry 的输出不是 http(s) 地址：${JSON.stringify(out.trim())}`);
        }
        return url;
      });
      registryUrl.catch(() => {
        registryUrl = undefined;
      });
    }
    return registryUrl;
  }

  /** 读 JSON；不存在或解析失败一律 undefined（调用方按「读不到」处理，不区分原因）。 */
  async function readJson(absPath: string): Promise<Record<string, unknown> | undefined> {
    return parseJson(await readText(fs, absPath));
  }

  async function rootHas(root: string, target: string): Promise<boolean | undefined> {
    const pkg = await readJson(`${root}/package.json`);
    if (!pkg || typeof pkg !== 'object' || Array.isArray(pkg)) return undefined;
    const { dependencies } = pkg;
    if (dependencies === undefined) return false;
    if (!dependencies || typeof dependencies !== 'object' || Array.isArray(dependencies)) return undefined;
    if (!Object.hasOwn(dependencies, target)) return false;
    const value = (dependencies as Record<string, unknown>)[target];
    return typeof value === 'string' && value.trim() ? true : undefined;
  }

  const readInstalled = (root: string, name: string) => readJson(`${root}/node_modules/${name}/package.json`);

  async function installedMismatch(root: string, name: string, version: string) {
    const installed = await readInstalled(root, name);
    if (installed?.name !== name || installed.version !== version || !(await rootHas(root, name)))
      return t('updateMismatch', { name, version });
  }

  function snapshotUnreadable(path: string, err: unknown): TextRef {
    return t('snapshotUnreadable', { path, error: textOf(err) });
  }

  /**
   * 快照保留原始字节与访问权限，只有明确的 ENOENT 才能在回滚时删除文件。
   */
  async function snapshotProject(root: string): Promise<Snapshot | TextRef> {
    const files: Snapshot = [];
    for (const file of PROJECT_FILES) {
      const path = `${root}/${file}`;
      let content: Uint8Array;
      try {
        content = await fs.readFile(path);
      } catch (err) {
        if ((err as NodeJS.ErrnoException).code !== 'ENOENT') return snapshotUnreadable(path, err);
        files.push({ path, content: undefined });
        continue;
      }
      try {
        // 跟随符号链接，权限和内容取自同一个文件。
        const { mode } = await fs.stat(path);
        files.push({ path: await fs.realpath(path), content, mode: mode & 0o7777 });
      } catch (err) {
        return snapshotUnreadable(path, err);
      }
    }
    return files;
  }

  /**
   * 把 snapshot 写回（npm 已退出，不会在写回之后再写一遍）：先写临时文件再改名换上，写到一半出错时目标仍是 npm 留下的那份、
   * 不是半截。不看中止信号：写回本身就是中止之后的收尾。返回没还原成的那几份与原因
   */
  async function restoreProject(snapshot: Snapshot): Promise<TextRef[]> {
    const failed: TextRef[] = [];
    for (const file of snapshot) {
      const { path, content } = file;
      try {
        if (content === undefined) await removeFile(path);
        else {
          const tmp = temporary(`${path}.aalis-restore`);
          try {
            await fs.writeFile(tmp, content, EXCLUSIVE);
            await fs.chmod(tmp, file.mode);
            await whileLocked(() => fs.rename(tmp, path));
          } catch (err) {
            await removeFile(tmp);
            throw err;
          }
        }
      } catch (err) {
        failed.push(t('restoreFailedItem', { path, error: textOf(err) }));
      }
    }
    return failed;
  }

  async function mismatch(snapshot: Snapshot, reason: TextRef) {
    const failed = await restoreProject(snapshot);
    return { ok: false, message: failed.length ? t('npmRestoreFailed', { reason, items: failed }) : reason };
  }

  /**
   * 跑一条会改安装树的 npm（install、uninstall）。本激活关闭时随中止信号打断：等它退出后把 package.json 与锁文件写回
   * snapshot，返回中止的回执。npm 自身失败也先还原文件，再把失败原因交给调用方
   */
  async function npmOnTree(
    args: string[],
    root: string,
    snapshot: Snapshot,
    extraEnv?: Record<string, string>,
  ): Promise<TextRef | undefined> {
    if (signal.aborted) return t('abortedNoChange');
    try {
      await npm(args, root, INSTALL_TIMEOUT_MS, extraEnv);
      return undefined;
    } catch (err) {
      const aborted = signal.aborted;
      const failed = await restoreProject(snapshot);
      if (!aborted) {
        if (!failed.length) throw err;
        throw new TextError(t('npmRestoreFailed', { reason: textOf(err), items: failed }));
      }
      const message = failed.length === 0 ? t('interrupted') : t('interruptedRestoreFailed', { items: failed });
      log.warn(`npm ${args.join(' ')} 随本插件停用被中止：${toSource(message)}（安装目录 ${root}）`);
      return message;
    }
  }

  /**
   * 插件名即包名。这个名字被不是从这个包加载的插件占着（宿主直接登记的）时，那些实例、配置与它提供的服务都不是这个包的：
   * 卸这个包只卸包
   */
  function heldByHost(name: string): boolean {
    return deps.isPluginRegistered(name) && !deps.loaded(name);
  }

  /**
   * 卸载 name 会打断的插件（{@link findServiceDependents}）；名字被宿主直接登记的插件占着时卸的只是包，断不了谁。
   * 卸载闸与市场的卸载前预警共用这一份
   */
  function dependentsOf(name: string, held = heldByHost(name)): string[] {
    if (held) return [];
    return findServiceDependents(name, deps.pluginStatus(), deps.services, plugin => deps.declaredProvides(plugin));
  }

  /** 返回该定义在注册表里的全部 instanceId。没有登记实例时只返回定义名。 */
  function instanceIdsFor(defName: string): string[] {
    const ids = deps
      .pluginStatus()
      .filter(p => p.name === defName)
      .map(p => p.instanceId);
    return ids.length > 0 ? ids : [defName];
  }

  /**
   * 装前类型闸：经 `npm view <spec> keywords --json` 读 registry 上的类型关键词（在项目根跑，
   * 沿用项目与本机的 npm 源配置），判据与卸载同一份（{@link nonMarketKind}）。返回拒绝理由，`undefined` = 放行。
   */
  async function installKindRefusal(npmPkg: string, root: string): Promise<TextRef | undefined> {
    const out = (await npm(['view', npmPkg, 'keywords', '--json'], root)).trim();
    // 包没有 keywords 字段时 npm 什么都不输出；spec 是版本范围时按版本逐个给出、返回二维数组
    const parsed: unknown = out ? JSON.parse(out) : [];
    const perVersion = Array.isArray(parsed) && parsed.length > 0 && parsed.every(Array.isArray) ? parsed : [parsed];
    for (const keywords of perVersion) {
      const kind = nonMarketKind(keywords);
      if (kind)
        return t(kind === 'other' ? 'installUnmarked' : 'installBundled', { name: npmPkg, kind: KIND_NAMES[kind] });
    }
  }

  // 其他实例可以随时改写安装目录。激活时先按主实例的定义记住版本，市场重载时沿用同一定义的记录。
  const ready = Promise.all(
    deps.pluginStatus().map(async ({ name, instanceId }) => {
      if (instanceId !== name || !deps.loaded(name)) return;
      await readRunningVersion(name);
    }),
  );

  async function readRunningVersion(name: string) {
    const def = deps.definition(name);
    const known = def && runningVersions.get(def);
    if (known !== undefined) return known;
    return runningVersion(def, (await readInstalled(deps.projectRoot(), name))?.version);
  }

  function runningVersion(definition: object | undefined, disk: unknown) {
    if (!definition) return disk;
    const known = runningVersions.get(definition);
    if (known !== undefined) return known;
    // 首次核对时缺少包清单，不能拿随后安装的版本推断进程已经加载的版本。
    const version = typeof disk === 'string' ? disk : null;
    runningVersions.set(definition, version);
    return version;
  }

  /**
   * 扫描后检查目标包本身的登记与激活状态。
   * 「声明了插件却没被发现」正是那条静默假成功——必须报失败，否则用户看到 ok 却什么也没装上。
   * 插件名即包名。就位查的是以包名登记的主实例是不是从目标包加载的，不只看名字已登记：名字被宿主直接登记的插件占着时
   * 发现驱动跳过目标包，同样报失败并写明。就位但主实例没有激活时仍回 ok：包确实装上、已进插件列表；
   * message 按 rescan 返回时的状态说明——激活失败（如缺配置，改好配置即可重试；初始化失败的回滚做完之前状态是 deactivating，
   * 失败说明已经有了，同样按激活失败说）、还在激活（这次 rescan 没有等它，例如它是并发的另一次扫描登记的；正在关、没有失败说明的
   * 还没定下来，同这一句）、等待 required 依赖、停用（配置文档里留着它的停用标记时扫描带着停用登记它）。
   * 本激活开始关闭就不等 rescan（{@link untilClosing}），按那时的状态说明；那时目标还没登记、名字也没被宿主占着的，
   * 扫描可能还没走到登记这一步，加载不加载得上还说不准，回 ok 并写明没等到它加载。
   */
  async function settleInstall(target: string, meta: Record<string, unknown>): Promise<InstallResult> {
    // rescan 只当副作用用（让加载器发现新包），**不看返回值**——判据是目标自身是否就位。
    const scanned = await untilClosing(deps.rescanPlugins());
    if (deps.loaded(target)) {
      // 这次新加载上的：运行中的就是这次装上的版本
      runningVersion(deps.definition(target), meta.version);
      const main = deps.pluginStatus().find(p => p.instanceId === target);
      const settled = (message: TextRef): InstallResult => ({ ok: true, message, plugin: target });
      switch (main?.state) {
        case 'error':
          return settled(t('installedErrored', { target, error: failureText(main) ?? t('seeLogs') }));
        case 'deactivating': {
          const error = failureText(main);
          return settled(
            error === undefined ? t('installedActivating', { target }) : t('installedErrored', { target, error }),
          );
        }
        case 'activating':
          return settled(t('installedActivating', { target }));
        case 'pending':
          return settled(t('installedPending', { target }));
        case 'disabled':
          return settled(t('installedDisabled', { target }));
      }
      return settled(t('installedLoaded', { target }));
    }
    if (!declaresPlugin(meta)) return { ok: true, message: t('installedNonPlugin', { target }) };
    if (deps.isPluginRegistered(target)) return { ok: false, message: t('installedNameTakenByHost', { target }) };
    if (!scanned) return { ok: true, message: t('installedNotWaited', { target }) };
    const reason = deps.loadFailure(target);
    return {
      ok: false,
      message: reason === undefined ? t('installedNotLoaded') : t('installedLoadFailed', { reason }),
    };
  }

  /**
   * 安装写根 dependencies，宿主的默认加载器从这里发现插件。
   */
  async function installTo(npmPkg: string): Promise<InstallResult> {
    const root = deps.projectRoot();
    const rootPkg = await readJson(`${root}/package.json`);
    if (hasWorkspaceProtocol(rootPkg)) {
      return { ok: false, message: t('workspaceInstall') };
    }
    let refused: TextRef | undefined;
    try {
      refused = await installKindRefusal(npmPkg, root);
    } catch (err) {
      // 查类型的 npm view 被中止：还没动文件
      if (signal.aborted) return { ok: false, message: t('abortedNoChange') };
      throw err;
    }
    if (refused) return { ok: false, message: refused };
    log.info(`正在安装: ${npmPkg} → 根依赖 + node_modules`);
    // **刻意不加 `--ignore-scripts`**：依赖树的 preinstall/install/postinstall 会照常执行。
    // 三条理由：脚手架自身就是裸 `npm install`（其生成的 README 也教用户裸装），加了会让
    // 「同一个包、同一个用户、两条途径」行为分叉；会打穿 plugin-tool-browser（puppeteer）；而真正的增量
    // 风险只有传递依赖的 install 脚本这一片——入口是 owner 级、包名由用户自己点选、包本体
    // 反正会被动态 import 执行（插件与内核同进程同权限，见 docs/concepts/security-model.md §1）。
    //
    // peer 护栏与更新预检相同（STRICT_PEERS_ENV）。代价：本就靠 legacy-peer-deps 容忍既有
    // peer 冲突的项目，市场安装会整体失败，故失败文案要点明原因（见 describeNpmFailure）。
    const snapshot = await snapshotProject(root);
    if (!Array.isArray(snapshot)) return { ok: false, message: snapshot };
    const target = stripVersion(npmPkg);
    if (deps.pluginStatus().some(p => p.name === target && p.state === 'deactivating'))
      return { ok: false, message: t('uninstallClosing', { target }) };
    const requested = npmPkg.slice(target.length + 1);
    // 热扫描不重载已加载的插件：装上别的版本只换了盘上的，要重启才用上，又没有更新那样的预检与回滚凭据。运行中的只放行写明它那一版
    // 的重装，别的（含不写版本、写范围或标签的）动盘之前拒绝，换版本走更新。认不出运行中是哪一版的（null）同样拒绝；没有登记的定义、
    // 盘上也没有包清单的（undefined）没有可比的
    const running = deps.loaded(target) ? await readRunningVersion(target) : undefined;
    if (running !== undefined && requested !== running)
      return {
        ok: false,
        message: t('installRunning', { target, version: typeof running === 'string' ? running : t('unknown') }),
      };
    const stopped = await npmOnTree(['install', npmPkg, ...INSTALL_FLAGS], root, snapshot, STRICT_PEERS_ENV);
    if (stopped) return { ok: false, message: stopped };
    const meta = await readInstalled(root, target);
    if (
      meta?.name !== target ||
      typeof meta.version !== 'string' ||
      !meta.version ||
      (meta.version !== requested && compareVersions(requested, requested) !== undefined) ||
      nonMarketKind(meta.keywords) ||
      !(await rootHas(root, target))
    )
      return mismatch(snapshot, t('installMismatch', { spec: npmPkg }));
    return settleInstall(target, meta);
  }

  /**
   * 在**项目副本**里预检整组目标版本；返回冲突要点，`undefined` = 通过。
   *
   * 为什么必须隔离到副本，而不是在 live tree 上跑 `--dry-run`（实测 npm 10.9.2）：
   * 1. `--dry-run` **有副作用**——它不碰项目清单与根目录的锁文件，却会把
   *    `node_modules/.package-lock.json`（npm 的隐藏 lockfile）重写成「目标版本已装」。
   *    紧接着的真装读到它就判定树已就绪，直接 `up to date` 什么都不做：于是声明成了新版、
   *    node_modules 里仍是旧代码，而旧代码能启动 → 重启成功 → 回滚永不触发 → 整次更新
   *    空转却报成功。副本里跑则 live tree 分毫未动，无需事后补救。
   * 2. 用户 `.npmrc` 里的 `legacy-peer-deps=true`（React 生态常见 workaround）会让 npm
   *    **完全不报** peer 告警，唯一的护栏静默失效。副本在项目树之外，天然不继承项目级
   *    配置，再用 npm_config_legacy_peer_deps=false 压掉用户级与全局配置。
   *
   * 副本不带项目的 .npmrc，只在项目里指定的私有源不参与预检，私有包可能因此解析失败。
   *
   * 判据只能是解析告警文本：`--dry-run --json` 实测只给 `{added, removed, changed,
   * audited, funding}`，无任何冲突信息；退出码在本场景恒为 0（npm 把命令行显式 spec
   * 视为用户意图，只 warn 就放行），`--strict-peer-deps` 在副本里同样不改变这一点，所以不传它。
   */
  async function preflightInSandbox(specs: string[], root: string): Promise<Array<string | TextRef> | undefined> {
    const tmp = await proc.makeTempDir('preflight');
    try {
      // 直接复制必需的清单和已有的锁文件，保留原始字节。
      for (const file of PROJECT_FILES) {
        try {
          await fs.copyFile(`${root}/${file}`, `${tmp.path}/${file}`);
        } catch (err) {
          if (file === MANIFEST || (err as NodeJS.ErrnoException).code !== 'ENOENT') throw err;
        }
      }
      let output: { stdout: string; stderr: string };
      try {
        output = await runNpm(
          ['install', ...specs, '--dry-run', '--no-audit', '--no-fund'],
          tmp.path,
          INSTALL_TIMEOUT_MS,
          STRICT_PEERS_ENV,
        );
      } catch (err) {
        if (signal.aborted || isTextError(err)) throw err;
        const raw = err instanceof Error ? err.message : String(err);
        if (NPM_PEER_FAILURE.test(raw)) return extractPeerConflicts(raw);
        log.error(`更新预检失败: ${raw}`);
        throw new TextError(npmFailure(err, raw));
      }
      const unmet = findUnmetPeers(`${output.stderr}\n${output.stdout}`, specs.map(stripVersion));
      return unmet.length > 0 ? unmet : undefined;
    } finally {
      await tmp.cleanup().catch(() => {});
    }
  }

  /**
   * 批量更新。形状是「一次算全量 → 整组预检 → 一次 install → 原地重载或一次重启」，
   * 要重启时重启次数恒为 1，与改了多少个包无关（语义见 {@link PackageManagerService.update}）。
   */
  async function updateAll(targets: UpdateTarget[]): Promise<UpdateResult> {
    const built = buildUpdateSpecs(targets);
    if (built.error) return { ok: false, message: built.error };
    const { specs } = built;

    const root = deps.projectRoot();
    const rootPkgPath = `${root}/package.json`;
    const rootPkgText = await readText(fs, rootPkgPath);
    if (rootPkgText === undefined) return { ok: false, message: t('noRootPackage', { path: rootPkgPath }) };
    const rootPkg = parseJson(rootPkgText);
    if (hasWorkspaceProtocol(rootPkg)) return { ok: false, message: t('workspaceUpdate') };
    // 只允许更新根依赖里以 semver 范围声明的包，见 isRegistryDep。
    const rootDependencies = (rootPkg?.dependencies ?? {}) as Record<string, string>;
    const notUpdatable = targets.filter(target => !isRegistryDep(rootDependencies[target.name]));
    if (notUpdatable.length > 0) {
      return { ok: false, message: t('notUpdatable', { names: notUpdatable.map(target => target.name) }) };
    }

    // ── 读取每个目标的当前实装版本 ──
    // 两处都要用：(a) 降级守卫；(b) 回滚凭据钉精确旧版。两者都不能靠根 package.json 的
    // 声明——那是**范围**，回滚时按范围重解析只会又解到刚崩掉的新版。
    const installedVersions = new Map<string, string>();
    for (const target of targets) {
      const version = (await readInstalled(root, target.name))?.version;
      if (typeof version === 'string') installedVersions.set(target.name, version);
      if (deps.loaded(target.name)) runningVersion(deps.definition(target.name), version);
    }

    // ── 降级守卫 ──
    // 拒绝而非放行的理由：registry 的 dist-tags.latest 可以**低于**本地已装版本（发布事故后
    // `npm dist-tag add pkg@旧版 latest` 回滚，或用户曾装过预发布版），此时「更新」会静默降级；
    // 读不到已装版本同样拒——无从判断方向就不动，用户可显式卸载重装。
    const notUpgrade = targets.filter(target => !isUpgrade(installedVersions.get(target.name), target.version));
    if (notUpgrade.length > 0) {
      const items = notUpgrade.map(({ name, version }) =>
        t('downgradeItem', { name, installed: installedVersions.get(name) ?? t('unknown'), version }),
      );
      return { ok: false, message: t('notUpgrade', { items }) };
    }

    // ── 预检：整组一次，不逐个 ──
    // 逐个预检发现不了「A@new 要 core>=0.10、B@new 要 core<0.10」这类只在合并时冲突的组合。
    log.info(`更新预检: ${specs.join(' ')}`);
    let verdict: Array<string | TextRef> | undefined;
    try {
      verdict = await preflightInSandbox(specs, root);
    } catch (err) {
      if (signal.aborted) return { ok: false, message: t('abortedNoChange') };
      return { ok: false, message: t('preflightFailed', { error: textOf(err) }) };
    }
    if (verdict) return { ok: false, message: t('preflightRejected'), conflicts: verdict };

    // ── 快照：预检过了才有必要 ──
    // lockfile 与 package.json 必须一起回退，否则还原后的树是「声明旧版、锁定新版」。被打断时本插件按它写回，装完交给宿主
    const snapshot = await snapshotProject(root);
    if (!Array.isArray(snapshot)) return { ok: false, message: snapshot };
    // 宿主接口收 UTF-8 字符串，保留 BOM。不能无损传给宿主的文件在安装前拒绝。
    const decoder = new TextDecoder('utf-8', { ignoreBOM: true, fatal: true });
    const restore: RestartRollback['restore'] = [];
    for (const { path, content } of snapshot) {
      if (content === undefined) restore.push({ path, content: '', deleteIfEmpty: true });
      else {
        try {
          restore.push({ path, content: decoder.decode(content) });
        } catch (err) {
          return { ok: false, message: snapshotUnreadable(path, err) };
        }
      }
    }

    // 装之前记下整棵树的实装版本。回滚不能只钉被点名的包：npm 会顺带把**传递依赖**升上去
    // （新版把某个依赖的下界抬高了），而回滚时 `npm install <被点名的包>@<旧版>` 只会
    // `changed 1 package` —— 被顺带升上去的那个仍满足旧版声明的范围，npm 不动它，于是它
    // 永久停在新版。有 lockfile 时不会（还原锁即还原全树），这是**无锁形态专有**的残留。
    //
    // 这条正落在本仓自己的依赖形状上：包间依赖写 `>=<当前版本> <1.0.0`，api 每 bump 一个
    // minor，下一版插件的下界就抬一格 —— plugin@old 要 `>=0.9.0`、plugin@new 要 `>=0.10.0`，
    // 更新把 api 拉到 0.10.0，回滚把插件退回 old，而 0.10.0 仍满足 `>=0.9.0`。若崩溃本来
    // 就是这次 api 升级引起的，回滚等于没做，进程 crash loop 而用户被告知已回滚。
    const beforeDeps = new Set<string>();
    const treeBefore = await readInstalledTree(fs, root, beforeDeps);

    // ── 提交 ──
    // 预检在副本里做，live tree 此刻**未被任何 dry-run 触碰**，可以直接装。
    try {
      const stopped = await npmOnTree(['install', ...specs, ...INSTALL_FLAGS], root, snapshot);
      if (stopped) return { ok: false, message: stopped };
    } catch (err) {
      return { ok: false, message: t('installFailedRetry', { error: textOf(err) }) };
    }

    for (const { name, version } of targets) {
      const problem = await installedMismatch(root, name, version);
      if (problem) return mismatch(snapshot, problem);
    }

    const named = new Set(targets.map(target => target.name));
    const afterDeps = new Set<string>();
    const treeAfter = await readInstalledTree(fs, root, afterDeps);
    const dependencies = [...new Set([...beforeDeps, ...afterDeps])];
    const alsoChanged = [...treeBefore].filter(([path, before]) => {
      if (named.has(path.split('/node_modules/')[0])) return false;
      const after = treeAfter.get(path);
      return after !== undefined && after !== before;
    });

    // 目标保留的依赖换版也要重启，原地重载可能命中同路径的模块缓存。其他包还要比较依赖是否可用。
    function dependencyChanged(path: string) {
      const owner = path.slice(0, path.lastIndexOf('/node_modules/'));
      if (!treeBefore.has(owner) || !treeAfter.has(owner)) return false;
      const before = resolvedVersion(treeBefore, path);
      const after = resolvedVersion(treeAfter, path);
      if (before === after) return false;
      if (!named.has(owner)) return true;
      return beforeDeps.has(path) && afterDeps.has(path) && before !== undefined && after !== undefined;
    }

    // ── 回滚凭据 ──
    // 装回更新前的样子：还原 package.json 与锁文件，再钉回旧版装一遍。原地换代码时新代码导入失败，本插件就地照它装回（见
    // undoUpdate）；要重启时交给宿主，只有它能观察到「新实例 ready 前夭折」。插件级失败不在此列
    // ——插件启动失败会停在 error 态且 WebUI 可见，自动回滚反而会掩盖问题。
    // postRestore 钉**精确旧版**，不用裸 `npm install`。
    // 裸 install 只能按还原后的 package.json 重解析，而声明通常是 caret 范围（`^1.0.0`），
    // 刚崩掉的新版（1.1.0）本身就满足它——于是 npm 又把它装回来，node_modules 分毫未变，
    // 而宿主照样报告已回滚，并重新启动进程运行旧版本。实测：有锁时正常，无锁时静默失效。
    // `--no-save` 保证 package.json 维持 restore 写回的原样，不被 npm 改写成 `^旧版`。
    // 再把顺带改了版本的顶层包一并钉回旧版（理由见上面 treeBefore 处的注释）。
    // 只回退**本来就在**的包：新增的包钉不回去（它更新前不存在），留给 npm 的 extraneous。
    const pinned = [...installedVersions, ...alsoChanged.filter(([path]) => !path.includes('/node_modules/'))].map(
      ([name, version]) => `${name}@${version}`,
    );
    const reinstall = ['install', ...pinned, '--no-save', '--no-audit', '--no-fund'];
    const rollback: RestartRollback = {
      reason: `marketplace-update:${specs.join(',')}`,
      restore,
      postRestore: {
        ...(await npmCommand(reinstall, deps)),
        cwd: root,
        env: deps.npmEnv(),
        display: npmText(reinstall),
      },
    };

    // ── 原地重载 ──
    // 依赖检查通过且目标都是经插件来源加载的插件时，逐个换上新代码。其他包换版或装前装后有一棵树读不到时重启。
    // 承载撤销通道的包及其必需服务也要重启。原地重载会关闭正在处理本次更新的激活，包管理与服务端都在等更新完成。
    // 有一个没换上就停下：插件来源记下了导入没成的原因（新代码导入失败、交不出同名的定义）时照回滚凭据就地装回；没有原因的
    // （内核拒收了新定义等）照旧重启，重启后按盘上的新版起
    if (
      treeBefore.size > 0 &&
      treeAfter.size > 0 &&
      alsoChanged.length === 0 &&
      !dependencies.some(dependencyChanged) &&
      targets.every(target => deps.loaded(target.name)) &&
      !requiresRestart(named)
    ) {
      let swapped = 0;
      for (const { name, version } of targets) {
        if (!(await deps.reloadPlugin(name))) break;
        runningVersion(deps.definition(name), version);
        swapped++;
      }
      if (swapped === targets.length) {
        log.info(`更新完成，已原地重载: ${specs.join(' ')}`);
        return { ok: true, restarting: false, message: t('updatedReloaded', { specs }) };
      }
      const { name } = targets[swapped];
      const reason = deps.loadFailure(name);
      if (reason !== undefined) {
        return undoUpdate(
          name,
          reason,
          targets.slice(0, swapped).map(target => target.name),
          snapshot,
          root,
          reinstall,
          installedVersions,
        );
      }
    }

    // ── 重启接管 ──
    try {
      deps.restartApp(rollback);
    } catch (err) {
      // 宿主不提供重启（嵌入宿主）或应用已开始停机时同步抛错：包已装好、不会重启，锁照常放开，回执照实说
      return { ok: true, restarting: false, message: t('updatedRestartUnavailable', { specs, error: textOf(err) }) };
    }
    log.info(`更新完成，正在重启接管: ${specs.join(' ')}`);
    // 重启受理之后锁不再释放：重启是延迟发生的，这段窗口放新操作进来会被 process.exit 腰斩。
    terminal = true;
    return { ok: true, restarting: true, message: t('updated', { specs }) };
  }

  /** 重载必需服务的提供者会连带关闭依赖它的插件。包管理和界面尚在等待这次更新，不能在这里等它们关闭。 */
  function requiresRestart(named: Set<string>): boolean {
    const keep = new Set(deps.recoveryChannelProviders());
    const status = deps.pluginStatus();
    for (const name of keep) {
      if (named.has(name)) return true;
      for (const plugin of status) {
        if (plugin.name !== name) continue;
        for (const use of plugin.uses) {
          if (use.kind !== 'required') continue;
          for (const provider of deps.services.inspect(use.service)) {
            const owner = status.find(p => p.instanceId === provider.seat);
            if (owner) keep.add(owner.name);
          }
        }
      }
    }
    return false;
  }

  /**
   * 原地换代码时 name 的新代码导入失败（插件来源记下的原因是 reason）：照回滚凭据就地装回更新前的版本，与宿主在新实例起不来
   * 时做的相同——还原 package.json 与锁文件，都还原了才跑钉回旧版的安装（部分还原的树上再装比不装更糟）。name 与排在它后面的
   * 包还没换代码、跑着旧代码；swapped 是排在它前面、已换上新代码的包，盘上装回之后重启才换回，重启不带回滚凭据（盘上已是更新
   * 前的样子），没有这样的包时不重启。装回没做完时不重启，回执写明怎样手动装回
   */
  async function undoUpdate(
    name: string,
    reason: string | TextRef,
    swapped: string[],
    snapshot: Snapshot,
    root: string,
    reinstall: string[],
    installedVersions: ReadonlyMap<string, string>,
  ): Promise<UpdateResult> {
    log.warn(`更新途中 ${name} 的新代码没导入成（${toSource(reason)}），装回更新前的版本`);
    const command = npmText(reinstall);
    let unfinished: TextRef | undefined;
    const failed = await restoreProject(snapshot);
    if (failed.length > 0) {
      unfinished = t('importRestoreFailed', {
        name,
        reason,
        items: failed,
        command,
      });
    } else {
      try {
        await npm(reinstall, root, INSTALL_TIMEOUT_MS);
        for (const [pkg, version] of installedVersions) {
          const problem = await installedMismatch(root, pkg, version);
          if (problem) throw new TextError(problem);
        }
      } catch (err) {
        unfinished = t('importReinstallFailed', { name, reason, error: textOf(err), command });
      }
    }
    if (unfinished) {
      log.warn(`没能装回更新前的版本：${toSource(unfinished)}`);
      const message =
        swapped.length > 0 ? textClauses([unfinished, t('swappedRestartAfter', { swapped })]) : unfinished;
      return { ok: false, restarting: false, message };
    }
    if (swapped.length === 0) return { ok: false, restarting: false, message: t('importRolledBack', { name, reason }) };
    try {
      deps.restartApp();
    } catch (err) {
      return {
        ok: false,
        restarting: false,
        message: t('importRolledBackRestartUnavailable', { name, reason, swapped, error: textOf(err) }),
      };
    }
    log.info(`已装回更新前的版本，正在重启换回已换上新代码的: ${swapped.join(' ')}`);
    terminal = true;
    return { ok: false, restarting: true, message: t('importRolledBackRestarting', { name, reason, swapped }) };
  }

  return {
    ready,
    update: targets => exclusive(t('opUpdate', { names: targets.map(x => x.name) }), () => updateAll(targets)),

    install: npmPkg =>
      exclusive(t('opInstall', { name: npmPkg }), async () => {
        const bad = validatePackageSpec(npmPkg);
        if (bad) return { ok: false, message: bad };
        return installTo(npmPkg);
      }),

    uninstall: (pluginName, options) =>
      exclusive(t('opUninstall', { name: pluginName }), () => uninstallOne(pluginName, options)),

    serviceDependents: dependentsOf,

    registry,

    async settled() {
      await Promise.allSettled([current, registryUrl]);
    },
  };

  async function uninstallOne(
    pluginName: string,
    { removeConfig = false }: UninstallOptions = {},
  ): Promise<{ ok: boolean; message: string | TextRef }> {
    const bad = validatePackageSpec(pluginName);
    if (bad) return { ok: false, message: bad };

    const root = deps.projectRoot();
    const meta = await readInstalled(root, pluginName);
    if (!meta) {
      // 不在安装集里却已加载上的，是插件来源从别处加载的（如数据目录 self/custom-plugins 里她写的）：没有包可卸
      if (deps.loaded(pluginName)) return { ok: false, message: t('uninstallNotInstalled', { name: pluginName }) };
      return { ok: false, message: t('noPackageJson', { name: pluginName }) };
    }

    // ── 闸一：类型 ──
    // 装卸范围见 nonMarketKind。卸掉内核或宿主会让实例无法启动，市场也随之不可用，用户无法在界面里撤销。
    // 更新的重启与回滚条件见 updateAll。
    const kind = nonMarketKind(meta.keywords);
    if (kind) {
      return {
        ok: false,
        message: t(kind === 'core' || kind === 'runtime' ? 'uninstallVital' : 'uninstallPruned', {
          name: pluginName,
          kind: KIND_NAMES[kind],
        }),
      };
    }

    // ── 闸一之二：承载「撤销通道」的服务提供者不能被卸掉 ──
    //
    // 与内核/宿主同一条判据的另一半：**这个操作会把你用来撤销它的通道一起销毁**。
    // 市场页要能用，靠三样东西同时在：`webui-client`（页面本身）、`webui-server`（托管它
    // 并提供 HTTP 面）、`package-manager`（装卸能力本身）。少任何一样，用户就只能开 shell。
    //
    // 只拦「当前生效的那个」：想换实现的正常路径是「装新的 → 切过去 → 再卸旧的」，
    // 那时它已不是提供者，本闸自然放行。
    const lifeline = deps.recoveryChannelProviders();
    if (lifeline.includes(pluginName)) {
      return { ok: false, message: t('lifeline', { name: pluginName }) };
    }

    // ── 闸二：来源 ──
    // 只有根依赖里以 semver 范围声明的才归市场管。workspace: 是用户自己的源码（删了不可逆，
    // 且多半在 git 里）；file:/link: 指向本地目录；git/URL 是外部源；不在根依赖里的是传递依赖。
    const rootPkg = await readJson(`${root}/package.json`);
    const request = ((rootPkg?.dependencies ?? {}) as Record<string, string>)[pluginName];
    const origin = classifyDepSpec(request);
    if (origin !== 'registry') {
      const why: Record<Exclude<DepOrigin, 'registry'>, TextRef> = {
        workspace: t('originWorkspace'),
        link: t('originLink'),
        git: t('originGit'),
        alias: t('originAlias'),
        transitive: t('originTransitive'),
      };
      return { ok: false, message: t('notFromMarket', { name: pluginName, why: why[origin] }) };
    }

    // 名字被宿主直接登记的插件占着时只卸包：不卸实例、不过服务依赖者闸、不整理配置
    const held = heldByHost(pluginName);

    // ── 闸三：服务依赖者 ──
    // 某服务没有别的插件正在提供时，卸掉它的提供者会打断 required 该服务的插件（已停用的不算）。
    // 与市场卸载前的预警同一份判定（serviceDependents）。
    const dependents = dependentsOf(pluginName, held);
    if (dependents.length > 0) {
      return { ok: false, message: t('breaksDependents', { dependents }) };
    }

    const snapshot = await snapshotProject(root);
    if (!Array.isArray(snapshot)) return { ok: false, message: snapshot };
    const stopped = await npmOnTree(['uninstall', pluginName, '--no-audit', '--no-fund'], root, snapshot);
    if (stopped) return { ok: false, message: stopped };
    if ((await rootHas(root, pluginName)) !== false)
      return mismatch(snapshot, t('uninstallMismatch', { name: pluginName }));
    // 从运行时注册表彻底移除（dispose + delete），幂等。只发起、不等它们关完：清理不返回时照样整理配置、回执，强制退出后
    // 重启也不留它们的停用标记；关完之后插件列表里不再有它们
    const instanceIds = held ? [] : instanceIdsFor(pluginName);
    for (const id of instanceIds) deps.unloadPlugin(id);
    log.info(`${pluginName}: 已从根依赖与 node_modules 移除`);
    if (held) return { ok: true, message: t('uninstalledNameTakenByHost', { name: pluginName }) };
    // 包已经卸掉了，配置文件没写成不改变这一点：回执照样 ok，写明原因与残留
    try {
      if ((await deps.cleanupConfig(instanceIds, removeConfig)) === 'noDocument')
        return { ok: true, message: t('uninstalledNoDocument', { name: pluginName }) };
    } catch (err) {
      return {
        ok: true,
        message: t(removeConfig ? 'uninstalledConfigUnsaved' : 'uninstalledFlagUnsaved', {
          name: pluginName,
          error: textOf(err),
        }),
      };
    }
    return {
      ok: true,
      message: t(removeConfig ? 'uninstalledConfigRemoved' : 'uninstalledConfigKept', { name: pluginName }),
    };
  }
}

export default definePlugin({
  name: '@aalis/plugin-package-manager',
  displayName: t('displayName'),
  subsystem: 'system',
  uses,
  async apply(caps) {
    caps.provide.use(packageManager, await createService(caps), { label: 'package-manager' });
  },
});
