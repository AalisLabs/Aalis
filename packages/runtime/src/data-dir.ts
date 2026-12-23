import {
  chmodSync,
  type Dirent,
  existsSync,
  linkSync,
  mkdirSync,
  mkdtempSync,
  readdirSync,
  rmSync,
  statSync,
  writeFileSync,
} from 'node:fs';
import { homedir } from 'node:os';
import { basename, isAbsolute, join, normalize, resolve } from 'node:path';
import { DATA_DIR_NAME, envPrefix, type HostPaths } from '@aalis/api-host-paths';
import { CORE_CONFIG_SCHEMA } from '@aalis/core';
import { defaultsFrom } from '@aalis/schema-config';
import { stringify as stringifyYaml } from 'yaml';

// ============================================================
// 数据目录：解析、路径派生与初始化
// ============================================================
//
// 数据目录装着一个实例的全部状态与密钥，只在这里解析，core 不参与。进程的 cwd 不带语义：
// 唯一的例外是命令行与环境变量里写的相对路径，它们按启动时的 cwd 解析一次（那是用户在 shell 里的意图），
// 之后全程只用绝对路径。

/** 宿主件的路径参数必须是绝对路径：相对路径会按调用那一刻的 cwd 解析，而 cwd 不带语义 */
export function assertAbsolute(what: string, p: string): void {
  if (!isFullyAbsolute(p)) throw new Error(`${what} must be an absolute path: ${p}`);
}

/** profile 名既拼进 `data-<profile>`，也拼进数据库名：只许小写字母、数字与连字符，挡住 `../x` 这类跳出。 */
const PROFILE_PATTERN = /^[a-z0-9][a-z0-9-]{0,31}$/;

/**
 * 宿主应用只给一个名字，照给人看的样子写。它的小写拼进主配置文件名、日志的 scope 与终端提示的前缀，大写拼进环境变量名
 * （api-host-paths 的 envPrefix）：只许字母与数字、字母开头、32 个字符以内，也挡住 `../x` 这类跳出
 */
const APP_NAME_PATTERN = /^[A-Za-z][A-Za-z0-9]{0,31}$/;

/** 宿主应用给的名字的两种写法：原样是显示名，小写是应用名（{@link HostPaths} 的 displayName 与 name）。名字不合法时交回 undefined */
export function nameForms(given: string): Pick<HostPaths, 'name' | 'displayName'> | undefined {
  return APP_NAME_PATTERN.test(given) ? { name: given.toLowerCase(), displayName: given } : undefined;
}

const SECRETS_FILE = 'secrets.yaml';

/**
 * 每次初始化在数据目录里建一个只属于这一次的临时目录，名字以它打头，主配置先写在里面。上次初始化断在发布之前留下的
 * 也是宿主自己的条目：留着不删，也不沿用
 */
const STAGING_PREFIX = '.init-';

/**
 * `--init` 只在空目录、或只有宿主自己的条目（上次初始化中途失败留下的）的目录里做。名字与类型都对的才是宿主的：`logs`、
 * `run` 是目录，密钥文件是文件，这三样顺着符号链接看（日志目录、密钥文件可以链到别处）；初始化的临时目录是目录。macOS 留下的
 * `.DS_Store` 是文件，同样不挡。名字相同、类型不对的是别的目录里碰巧同名的东西。插件的数据所在的目录不在其列：
 * 主配置不在而它们在，是一个用过的数据目录丢了主配置，不往上面铺默认配置
 */
function isLayoutEntry(dir: string, entry: Dirent): boolean {
  const { name } = entry;
  if (name === '.DS_Store') return entry.isFile();
  if (name.startsWith(STAGING_PREFIX)) return entry.isDirectory();
  if (name !== SECRETS_FILE && name !== 'logs' && name !== 'run') return false;
  const target = statSync(join(dir, name), { throwIfNoEntry: false });
  return (name === SECRETS_FILE ? target?.isFile() : target?.isDirectory()) === true;
}

/**
 * 绝对路径。Windows 上还要带盘符或 UNC 前缀：`\aalis` 这类按当前盘解析，仍然依赖 cwd。
 */
export function isFullyAbsolute(p: string, platform: NodeJS.Platform = process.platform): boolean {
  return platform === 'win32' ? /^(?:[A-Za-z]:[\\/]|\\\\)/.test(p) : isAbsolute(p);
}

/** 启动命令的输入有误（不认识的参数、参数缺值、profile 名不合法、来源冲突）：宿主据此一行报错退出。 */
export class HostArgsError extends Error {
  override name = 'HostArgsError';
}

/** 启动命令的参数。 */
export interface HostArgs {
  data?: string;
  profile?: string;
  /** `--init`：初始化数据目录后退出 */
  init: boolean;
  /** `--service`：由服务管理器启动进程；实例锁被占时按正常退出，免得被服务管理器反复重新启动 */
  service: boolean;
}

/**
 * 启动命令只认这几个参数：`--data <dir>`、`--data=<dir>`、`--profile`、`--init`、`--service`。`--` 跳过：`pnpm dev -- --init` 会把
 * `--` 原样传进来。别的参数一律报错：带着不认识的参数照常启动，打错或写了改过名的参数时会落到缺省的数据目录上，进了不该进的实例。
 */
export function parseHostArgs(argv: readonly string[]): HostArgs {
  const out: HostArgs = { init: false, service: false };
  for (let i = 0; i < argv.length; i++) {
    const arg = argv[i]!;
    if (arg === '--') continue;
    if (arg === '--init' || arg === '--service') {
      out[arg === '--init' ? 'init' : 'service'] = true;
      continue;
    }
    // 取值里可以有换行（目录名里合法），所以带 s 标志
    const m = /^--(data|profile)(?:=(.*))?$/s.exec(arg);
    if (!m) {
      const name = arg.split('=')[0];
      // 这两个开关单独写的上面已认下，到这里的是带了取值的
      if (name === '--init' || name === '--service') throw new HostArgsError(`${name} takes no value`);
      throw new HostArgsError(`Unknown argument ${name}: the start command takes --data, --profile, --init, --service`);
    }
    const key = m[1] as 'data' | 'profile';
    const value = m[2] ?? argv[++i];
    // 分开写的取值不能是另一个参数：`--data --init` 是漏写了目录，不把 `--init` 当成目录名；以 `--` 打头的目录写成 `--data=<目录>`
    if (!value || (m[2] === undefined && value.startsWith('--'))) {
      throw new HostArgsError(`--${key} is missing a value`);
    }
    out[key] = value;
  }
  return out;
}

export interface ResolveDataDirInput {
  /** 应用名：读哪两个环境变量由它定（前缀见 api-host-paths 的 envPrefix） */
  name: string;
  args: Pick<HostArgs, 'data' | 'profile'>;
  env: Readonly<Record<string, string | undefined>>;
  /** 部署目录（安装集），必须是绝对路径：没另行指定时数据目录在它下面 */
  appDir: string;
  /** 解析命令行与环境变量里相对路径的基准：启动时的 cwd。取不到（目录已被删除）时不给，只有遇到相对路径才需要它 */
  cwd?: string;
  /** 用户主目录：展开 `--data` 与环境变量里开头的 `~` */
  userHome?: string;
}

/**
 * 数据目录的覆盖顺序：`--data` → 环境变量 `<前缀>DATA` → 部署目录下的 `data/`；给了 `--profile` / `<前缀>PROFILE` 时是部署目录下的
 * `data-<p>/`。前缀由应用名派生（`aalis` 的是 `AALIS_`）。缺省位置不在用户主目录下：没另行指定时，一个部署的配置、数据与日志都在部署目录里。
 * 指定了 profile、同时又有 `--data` 或 `<前缀>DATA` 时报错，不静默忽略 profile：以为进了测试实例、实际写进主实例，
 * 是这类配置错误最坏的后果。profile 只由这两处给，经 `--data` 选中的目录不论叫什么都没有 profile。
 */
export function resolveDataDir(input: ResolveDataDirInput): { dir: string; profile?: string } {
  const { name, args, env, appDir } = input;
  // 部署目录是宿主代码给的值：写错了不论这次谁胜出都报，免得换一台没设环境变量的机器才暴露
  if (!isFullyAbsolute(appDir)) throw new HostArgsError(`appDir must be an absolute path: ${appDir}`);
  const dataEnv = `${envPrefix(name)}DATA`;
  const profileEnv = `${envPrefix(name)}PROFILE`;
  // 环境变量设成空串（`AALIS_DATA=` 用来清掉它）视同没设
  const explicit = args.data ?? (env[dataEnv] || undefined);
  const profile = args.profile ?? (env[profileEnv] || undefined);
  if (explicit !== undefined && profile !== undefined) {
    const dataSource = args.data !== undefined ? '--data' : dataEnv;
    const profileSource = args.profile !== undefined ? '--profile' : profileEnv;
    throw new HostArgsError(`Both ${dataSource} and ${profileSource} are set; use only one of them`);
  }
  if (explicit !== undefined) return { dir: toAbsolute(explicit, input.userHome ?? homedir(), input.cwd) };
  if (profile === undefined) return { dir: join(appDir, DATA_DIR_NAME) };
  if (!PROFILE_PATTERN.test(profile)) {
    throw new HostArgsError(
      `Invalid profile name "${profile}": use only lowercase letters, digits and hyphens, start with a letter or digit, and keep it within 32 characters`,
    );
  }
  return { dir: join(appDir, `${DATA_DIR_NAME}-${profile}`), profile };
}

/**
 * 命令行与环境变量里的数据目录写法转成绝对路径。开头的 `~` 展开成用户主目录：`--data=~/x` 不经 shell 展开，
 * launchd、systemd 与容器的环境变量也不展开，不处理就会在 cwd 下建出一个名叫 `~` 的目录。
 * 主目录取自 HOME，它是相对路径或空串时展开出来的仍依赖 cwd：报错，不猜。
 */
function toAbsolute(value: string, userHome: string, cwd: string | undefined): string {
  if (/^~(?:[\\/]|$)/.test(value)) {
    if (!isFullyAbsolute(userHome)) {
      throw new HostArgsError(
        `Cannot expand ~: the home directory "${userHome}" is not an absolute path; write the data directory as an absolute path: ${value}`,
      );
    }
    return join(userHome, value.slice(2));
  }
  if (value.startsWith('~')) {
    throw new HostArgsError(`"~user" paths are not supported; write an absolute path: ${value}`);
  }
  if (isFullyAbsolute(value)) return normalize(value);
  if (cwd === undefined) {
    throw new HostArgsError(
      `The current directory no longer exists; write the data directory as an absolute path: ${value}`,
    );
  }
  return resolve(cwd, value);
}

/**
 * 由数据目录、安装集与应用名派生宿主自己用的各处路径；显示名原样带上，没给时就是应用名。
 * 数据目录下放插件数据的各处不在这里：位置由提供存储的一方定
 */
export function derivePaths(
  data: string,
  app: string,
  { name, displayName = name, profile }: { name: string; displayName?: string; profile?: string },
): HostPaths {
  // 冻结：同一个对象交给每个插件，任何一处改了它（例如改 app）都会把别的插件的装卸目录一起带偏
  return Object.freeze({
    name,
    displayName,
    data,
    ...(profile !== undefined ? { profile } : {}),
    app,
    config: join(data, `${name}.config.yaml`),
    secrets: join(data, SECRETS_FILE),
    logs: join(data, 'logs'),
    run: join(data, 'run'),
  });
}

/** 这个路径上有没有东西。只有「不存在」（ENOENT）算没有；别的错误（进不去、路径中间一段不是目录等）照抛 */
export function pathExists(path: string): boolean {
  try {
    statSync(path);
    return true;
  } catch (err) {
    if ((err as NodeJS.ErrnoException).code === 'ENOENT') return false;
    throw err;
  }
}

/**
 * 初始化的判据：主配置文件存在。只有「不存在」算没初始化；别的错误（数据目录进不去、它的路径上放的不是目录等）照抛，
 * 不把它说成没初始化
 */
export function isDataDirInitialized(paths: HostPaths): boolean {
  return pathExists(paths.config);
}

/**
 * 建数据目录：目录 0700，写默认主配置与空的密钥文件（0600），建宿主自己用的子目录。主配置只有日志级别与空的插件段。
 * 已初始化时拒绝，不覆盖任何文件：主配置先写进这一次独有的临时目录，再以「不存在才建」的原子操作发布，两次初始化交叠时
 * 各写各的，后做完的一次报已初始化，不盖掉先做完的那一份。目录已存在时只接受空目录，或只有宿主自己条目的目录
 * （上次初始化中途失败），沿用并收紧为 0700：`--data ~ --init` 这类笔误不能把用户主目录改成 0700、再往里铺一层布局。
 * 已有的条目与宿主的同名、类型不对时同样拒绝，什么都不改
 */
export function initDataDir(paths: HostPaths): void {
  const alreadyInitialized = () => new HostArgsError(`The data directory is already initialized: ${paths.data}`);
  if (isDataDirInitialized(paths)) throw alreadyInitialized();
  if (existsSync(paths.data)) {
    const foreign = readdirSync(paths.data, { withFileTypes: true })
      .filter(entry => !isLayoutEntry(paths.data, entry))
      .map(entry => entry.name);
    if (foreign.length > 0) {
      // 交叠的另一次初始化在上面看过主配置之后才发布：列出来的是它的主配置，照已初始化报，不说成别人的条目
      if (isDataDirInitialized(paths)) throw alreadyInitialized();
      const shown = foreign.slice(0, 3).join(', ') + (foreign.length > 3 ? ' and more' : '');
      throw new HostArgsError(
        `The directory is not empty (it contains ${shown}); cannot initialize a data directory here: ${paths.data}`,
      );
    }
  }
  mkdirSync(paths.data, { recursive: true, mode: 0o700 });
  chmodSync(paths.data, 0o700);
  for (const dir of [paths.logs, paths.run]) mkdirSync(dir, { recursive: true });
  // 密钥文件先建：主配置是初始化的判据，最后写，中途失败时下次仍能重新初始化。独占创建，不先看在不在：已经有了的
  // （上次初始化留下的，或交叠的另一次初始化刚建的）只收紧权限
  try {
    writeFileSync(paths.secrets, '', { mode: 0o600, flag: 'wx' });
  } catch (err) {
    if ((err as NodeJS.ErrnoException).code !== 'EEXIST') throw err;
    chmodSync(paths.secrets, 0o600);
  }
  // 写到一半断了（磁盘写满、进程被杀）只留下半个临时文件：主配置要么不在、要么完整。不论成败都删掉这一次的临时目录
  const { logLevel } = defaultsFrom(CORE_CONFIG_SCHEMA);
  const staging = mkdtempSync(join(paths.data, STAGING_PREFIX));
  try {
    const staged = join(staging, basename(paths.config));
    writeFileSync(staged, stringifyYaml({ logLevel, plugins: {} }), { mode: 0o600, flag: 'wx' });
    // link 在主配置已存在时原子失败：交叠的另一次初始化先发布了主配置（之后可能已被改过），不盖掉它
    try {
      linkSync(staged, paths.config);
    } catch (err) {
      if ((err as NodeJS.ErrnoException).code !== 'EEXIST') throw err;
      throw alreadyInitialized();
    }
  } finally {
    rmSync(staging, { recursive: true, force: true });
  }
}
