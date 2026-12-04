import { randomBytes } from 'node:crypto';
import { type BigIntStats, createReadStream, type FSWatcher, watch as fsWatch, type Stats, statSync } from 'node:fs';
import {
  chmod,
  lstat,
  mkdir,
  open,
  readdir,
  readFile,
  realpath,
  rename,
  rm,
  stat,
  unlink,
  writeFile,
} from 'node:fs/promises';
import { basename, dirname, extname, isAbsolute, join, relative, resolve, sep } from 'node:path';
import { checkpoint } from '@aalis/api-checkpoint';
import { type CheckResult, doctor } from '@aalis/api-doctor';
import { type HostPaths, hostPaths } from '@aalis/api-host-paths';
import { isReachCredential, type ReachCredential } from '@aalis/api-reach';
import {
  type LocalEntry,
  type LocalFiles,
  type LocalStat,
  type StorageEntry,
  type StorageListResult,
  type StorageReadStreamResult,
  type StorageRootInfo,
  type StorageService,
  type StorageStat,
  type StorageUnwatch,
  type StorageWatchEvent,
  type StorageWatchListener,
  type StorageWriteOptions,
  storage,
} from '@aalis/api-storage';
import {
  config,
  definePlugin,
  type Logger,
  lifecycle,
  logger,
  optional,
  provide,
  type Services,
  services,
} from '@aalis/core';
import { defineConfig, parseConfig } from '@aalis/schema-config';
import { TextError, textOf } from '@aalis/schema-i18n';
import { t } from './texts.js';

const PLUGIN_NAME = '@aalis/plugin-storage-local';

/**
 * 这个插件不是沙箱。它做四件事：
 *
 * 1. 给若干本机目录起稳定的名字：插件自己的数据在数据目录下的内部根里，文件工具用的根在 roots 数组里声明
 *    （缺省只有 workspace），让上层用 URI 表示文件，避免到处写宿主机绝对路径。
 * 2. 在每条 API 内对 `..` 穿越做规范化与校验，防止"workspace:/../../etc/passwd"
 *    这类逻辑越界 bug。
 * 3. 把所有读/写/删过一道 logger，作为统一审计点。
 * 4. 宿主控制文件的执行点兜底：不管经哪个根进来，密钥文件读写都拒，主配置拒写（见 {@link HostFileGuard}）。
 * 5. 按触及凭据开本机文件视图（{@link LocalView}）：文件工具按真实路径读写，每次操作按凭据再核一次，改动交检查点。
 *
 * 它无法阻止 run_python / shell 等子进程在拿到 cwd 之后访问 OS 用户可访问的任何文件——
 * 这种隔离只能靠 OS 用户权限或容器层。请按这个边界来理解和配置。
 *
 * 关于 browsable：仅是给"文件浏览器类 UI"的 hint。WebUI 没有文件浏览页，不读它；
 * 这些根供 agent 与工具按 URI 寻址。
 *
 * 当 agent 需要访问默认根之外的目录时：
 *   - 推荐：在 roots 里加一条具名根（如 share / project_x），路径限定到目标目录
 *   - 一刀切：在 roots 里加 { name: host, path: '/' }，agent 即可用 host:/绝对路径 访问
 *     宿主机任何位置（高危，启动时会有 WARN 日志）
 */

/**
 * 用户 roots 缺省时注册的根：只有文件工具的工作根，没写 path，指向默认工作区目录（host-paths 的 workspace）。插件自己的数据
 * 都在下面的内部路由根里
 */
const DEFAULT_ROOTS: RootEntryConfig[] = [
  {
    name: 'workspace',
    label: 'Workspace',
    kind: 'workspace',
    browsable: true,
    readable: true,
    writable: true,
    deletable: true,
  },
  // 高危直通：取消注释或改 enabled 字段无意义——存在即注册。如需 host:/ 直通根，把下行加进 roots：
  // { name: 'host', path: '/', label: '宿主机根', kind: 'host', browsable: false, readable: true, writable: false, deletable: false },
];

/** 插件读写、可删的内部根的权限位 */
const PRIVATE = { browsable: false, readable: true, writable: true, deletable: true } as const;

/**
 * 插件内置的内部路由根，不受用户 roots 影响，不在文件页出现。位置由本插件定，都在宿主给的数据目录下（state、tmp、cache、places、
 * self）；logs 是宿主自己的目录，位置取自 host-paths。在用户根之后注册；
 * 用户 roots 里与内部根同名的项被跳过并告警（内部根优先）。见计划书「插件数据约定」。
 * - data：插件状态（数据库、向量库、checkpoint、会话与附件……）。附件句柄里的根名 data 保留，映射到 state/，
 *   不改写历史。可删：/clear 的附件清理依赖它；删除面由各工具自身档位把关。
 * - pluginData：各插件的私有数据目录 state/plugins。
 * - tmp、cache：临时区与缓存；logs：runtime 写文件日志的目录，只读。
 * - places：聊天窗口的文件夹，各窗口在它下面各占一个目录；是给她干活的地方，改动照工作区记。
 * - self：存下来就会自己生效、owner 与她都会读改的内容（人设、技能等），各插件经 api-storage 的 content 在里面按目录名分开。
 *   原来按用途分开的人设卡、技能、编排定义三个根合成了这一个，self:/persona/../skills/x 仍在 self 根里：一个插件的路径
 *   拼接失误能碰到另一个插件的内容，这层隔离是有意放弃的。
 */
function internalRoots(paths: HostPaths): Array<RootEntryConfig & { path: string }> {
  const state = join(paths.data, 'state');
  return [
    { name: 'data', path: state, label: '状态', kind: 'data', ...PRIVATE },
    { name: 'pluginData', path: join(state, 'plugins'), label: '插件数据', kind: 'pluginData', ...PRIVATE },
    { name: 'tmp', path: join(paths.data, 'tmp'), label: '临时文件', kind: 'tmp', ...PRIVATE },
    { name: 'cache', path: join(paths.data, 'cache'), label: '缓存', kind: 'cache', ...PRIVATE },
    { name: 'places', path: join(paths.data, 'places'), label: '聊天窗口', kind: 'places', ...PRIVATE },
    {
      name: 'logs',
      path: paths.logs,
      label: '日志',
      kind: 'logs',
      browsable: false,
      readable: true,
      writable: false,
      deletable: false,
    },
    { name: 'self', path: join(paths.data, 'self'), label: '内容', kind: 'self', ...PRIVATE },
  ];
}

const configSchema = defineConfig({
  roots: {
    type: 'array',
    label: t('rootsLabel'),
    description: t('rootsDescription'),
    default: DEFAULT_ROOTS,
    onInvalid: 'error',
    items: {
      name: {
        type: 'string',
        label: t('nameLabel'),
        required: true,
        onInvalid: 'error',
        description: t('nameDescription'),
      },
      path: {
        type: 'string',
        label: t('pathLabel'),
        onInvalid: 'error',
        description: t('pathDescription'),
      },
      label: { type: 'string', label: t('labelLabel'), default: '' },
      kind: {
        type: 'string',
        label: t('kindLabel'),
        default: 'custom',
        description: t('kindDescription'),
      },
      browsable: {
        type: 'boolean',
        label: t('browsableLabel'),
        default: false,
        onInvalid: 'error',
        description: t('browsableDescription'),
      },
      readable: { type: 'boolean', label: t('readableLabel'), default: true, onInvalid: 'error' },
      writable: { type: 'boolean', label: t('writableLabel'), default: false, onInvalid: 'error' },
      deletable: { type: 'boolean', label: t('deletableLabel'), default: false, onInvalid: 'error' },
    },
  },
});

interface RootEntryConfig {
  name: string;
  /** 没写时指向默认工作区目录 */
  path?: string;
  label?: string;
  kind?: string;
  browsable?: boolean;
  readable?: boolean;
  writable?: boolean;
  deletable?: boolean;
}

interface RootDefinition extends StorageRootInfo {
  realPath: string;
}

function isInside(parent: string, child: string): boolean {
  const rel = relative(parent, child);
  return rel === '' || (!!rel && !rel.startsWith('..') && !isAbsolute(rel));
}

function normalizeRelPath(relPath: string): string {
  return relPath.replace(/^\/+/, '');
}

function toUri(root: string, relPath: string): string {
  const normalized = normalizeRelPath(relPath).replace(/\\/g, '/');
  return `${root}:/${normalized}`;
}

function parseUri(uri: string): { root: string; relPath: string } {
  const idx = uri.indexOf(':/');
  if (idx <= 0) throw new TextError(t('badUri', { uri }));
  const root = uri.slice(0, idx);
  const relPath = normalizeRelPath(uri.slice(idx + 2));
  return { root, relPath };
}

/**
 * 宿主控制文件的执行点兜底：密钥文件读写都拒，主配置拒写，只许 runtime 自己读写它们（见计划书「执行点兜底」）。
 * 不管目标经哪个根进来都查：
 * - 文件本身：按 (dev, ino) 比，硬链接与符号链接都挡得住；文件还不存在时按真实路径比（不分大小写，
 *   macOS 与 Windows 的卷默认不分），落在控制文件路径之下的也拒（不许把它建成目录）；
 *   ino 按 bigint 取：Windows 的 64 位文件 ID 转成 number 会丢低位，不同文件可能撞号；
 * - 整个子树：删除、移动、改名一个目录，或以写、删的方式把目录的本地路径交给别的工具时，按目录身份 (dev, ino)
 *   看它是不是控制文件的祖先目录。按身份而不按路径比：macOS 的 firmlink 与 bind mount 给同一个目录不同的路径。
 * 控制文件每次现查：主配置保存时整份换掉，inode 会变。
 */
class HostFileGuard {
  constructor(private readonly files: { secrets: string; config: string }) {}

  /**
   * `read`：读内容（只挡密钥文件）；`write`：写、删、移动（两个都挡）；`subtree`：目标是目录时连子树一起查。
   */
  async check(abs: string, mode: 'read' | 'write', subtree = false): Promise<void> {
    const guarded = mode === 'read' ? [this.files.secrets] : [this.files.secrets, this.files.config];
    const target = await identify(abs);
    for (const file of guarded) {
      const control = await identify(file);
      const sameFile =
        target.stat !== undefined &&
        control.stat !== undefined &&
        target.stat.dev === control.stat.dev &&
        target.stat.ino === control.stat.ino;
      // 含路径相同（isInside 对同一路径判内）
      const underControl = isInside(foldCase(control.real), foldCase(target.real));
      const containsControl =
        subtree && target.stat?.isDirectory() === true && (await ancestorIds(control.real)).has(idOf(target.stat));
      if (sameFile || underControl) {
        // 读时只查密钥文件：主配置只在写时拦
        if (file !== this.files.secrets) throw new TextError(t('writeConfig'));
        throw new TextError(t(mode === 'read' ? 'readSecrets' : 'writeSecrets'));
      }
      if (containsControl) throw new TextError(t('containsControl'));
    }
  }
}

const foldCase = (p: string) => p.toLowerCase();
const idOf = (s: BigIntStats) => `${s.dev}:${s.ino}`;

/** 路径的真实路径与 stat；不存在时从最近的已存在祖先算真实路径、不给 stat */
async function identify(abs: string): Promise<{ real: string; stat?: BigIntStats }> {
  try {
    return { real: await realpath(abs), stat: await stat(abs, { bigint: true }) };
  } catch {
    /* 不存在或读不了：往上找 */
  }
  const missing: string[] = [];
  let dir = abs;
  for (;;) {
    missing.unshift(basename(dir));
    const parent = dirname(dir);
    if (parent === dir) return { real: abs };
    dir = parent;
    try {
      return { real: join(await realpath(dir), ...missing) };
    } catch {
      /* 继续往上 */
    }
  }
}

/** 控制文件的各级祖先目录的身份（找得到的那些） */
async function ancestorIds(real: string): Promise<Set<string>> {
  const ids = new Set<string>();
  let dir = dirname(real);
  for (;;) {
    try {
      ids.add(idOf(await stat(dir, { bigint: true })));
    } catch {
      /* 不存在的跳过 */
    }
    const parent = dirname(dir);
    if (parent === dir) return ids;
    dir = parent;
  }
}

/**
 * 一个根的存储操作：真实权限由 StorageRootInfo 的 readable/writable/deletable 位携带，每个操作先核对。
 * 不单独登记：{@link LocalStorage} 按 URI 的根名分给它。
 */
class ScopedStorageService implements StorageService {
  constructor(
    private readonly root: RootDefinition,
    private readonly guard: HostFileGuard,
    private readonly logger: Logger,
    /** 本次激活的清理登记：watch 建的 fs 监听器归提供者所有，提供者关闭时一并关闭 */
    private readonly onDispose: (fn: () => void, label?: string) => () => void,
  ) {}

  /**
   * 读路径 debug 日志去重：同一 key 在 LOG_DEDUP_MS 内只打一次。
   *
   * 背景：checkpoint manifest / file-reader meta / skills 目录在单次回合里会被反复读 list/read/stat，
   * debug 层级若每次都打一行，单次启动加载就能产生数百行噪声。
   * 这里用 LRU + 时间窗口去重，保留首次/边界事件，过滤密集重复。
   * write/delete/download 保持原样（频次低 + 有审计价值）。
   */
  private readonly recentLogAt = new Map<string, number>();
  private static readonly LOG_DEDUP_MS = 1000;
  private static readonly LOG_DEDUP_MAX = 512;

  private debugSampled(key: string, msg: string): void {
    const now = Date.now();
    const last = this.recentLogAt.get(key);
    if (last !== undefined && now - last < ScopedStorageService.LOG_DEDUP_MS) return;
    // LRU：超出上限时清理已过期的条目
    if (this.recentLogAt.size >= ScopedStorageService.LOG_DEDUP_MAX) {
      const cutoff = now - ScopedStorageService.LOG_DEDUP_MS;
      for (const [k, v] of this.recentLogAt) {
        if (v < cutoff) this.recentLogAt.delete(k);
      }
    }
    this.recentLogAt.set(key, now);
    this.logger.debug(msg);
  }

  listRoots(): StorageRootInfo[] {
    return [this.publicRoot()];
  }

  async list(uri: string): Promise<StorageListResult> {
    const relPath = this.parseSelfUri(uri);
    this.requirePermission('readable');
    const abs = await this.resolveExisting(relPath);
    const s = await stat(abs);
    if (!s.isDirectory()) throw new TextError(t('notDirectory'));
    const dispUri = toUri(this.root.name, relPath);
    this.debugSampled(`list:${dispUri}`, `storage.list ${dispUri}`);

    const entries = await readdir(abs);
    const result: StorageEntry[] = [];
    for (const name of entries) {
      const childRel = normalizeRelPath(`${relPath}/${name}`);
      try {
        const childAbs = await this.resolveExisting(childRel);
        const childStat = await stat(childAbs);
        result.push({
          name,
          path: childRel,
          uri: toUri(this.root.name, childRel),
          isDirectory: childStat.isDirectory(),
          size: childStat.isDirectory() ? 0 : childStat.size,
          mtime: childStat.mtime.toISOString(),
          ext: childStat.isDirectory() ? '' : extname(name).toLowerCase(),
        });
      } catch {
        // 跳过指向根目录外或无法读取的符号链接/条目。
      }
    }

    result.sort((a, b) => {
      if (a.isDirectory !== b.isDirectory) return a.isDirectory ? -1 : 1;
      return a.name.localeCompare(b.name);
    });

    return {
      root: this.publicRoot(),
      path: normalizeRelPath(relPath),
      entries: result,
    };
  }

  async stat(uri: string): Promise<StorageStat> {
    const relPath = this.parseSelfUri(uri);
    this.requirePermission('readable');
    const abs = await this.resolveExisting(relPath);
    const dispUri = toUri(this.root.name, relPath);
    this.debugSampled(`stat:${dispUri}`, `storage.stat ${dispUri}`);
    return this.statFromAbs(abs, relPath);
  }

  async readFile(uri: string, encoding?: BufferEncoding): Promise<string | Buffer> {
    const relPath = this.parseSelfUri(uri);
    this.requirePermission('readable');
    const abs = await this.resolveExisting(relPath);
    await this.guard.check(abs, 'read');
    const s = await stat(abs);
    if (s.isDirectory()) throw new TextError(t('readDirectory'));
    const dispUri = toUri(this.root.name, relPath);
    this.debugSampled(`read:${dispUri}`, `storage.read ${dispUri} size=${s.size}`);
    return encoding ? readFile(abs, encoding) : readFile(abs);
  }

  /** 字节区间读取（[start, end) 半开）——大文件窗口化访问，绝不整文件载入 */
  async readFileRange(uri: string, start: number, end: number): Promise<Buffer> {
    const relPath = this.parseSelfUri(uri);
    this.requirePermission('readable');
    const abs = await this.resolveExisting(relPath);
    await this.guard.check(abs, 'read');
    const s = await stat(abs);
    if (s.isDirectory()) throw new TextError(t('readDirectory'));
    const from = Math.max(0, Math.floor(start));
    const to = Math.min(s.size, Math.floor(end));
    if (to <= from) return Buffer.alloc(0);
    const fh = await open(abs, 'r');
    try {
      const buf = Buffer.alloc(to - from);
      await fh.read(buf, 0, to - from, from);
      return buf;
    } finally {
      await fh.close();
    }
  }

  async createReadStream(uri: string): Promise<StorageReadStreamResult> {
    const relPath = this.parseSelfUri(uri);
    this.requirePermission('readable');
    const abs = await this.resolveExisting(relPath);
    await this.guard.check(abs, 'read');
    const fileStat = await this.statFromAbs(abs, relPath);
    if (fileStat.isDirectory) throw new TextError(t('downloadDirectory'));
    this.logger.info(`storage.download ${toUri(this.root.name, relPath)} size=${fileStat.size}`);
    return { stream: createReadStream(abs), stat: fileStat };
  }

  async writeFile(uri: string, data: string | Buffer, options?: StorageWriteOptions): Promise<void> {
    const relPath = this.parseSelfUri(uri);
    this.requirePermission('writable');
    if (!relPath) throw new TextError(t('overwriteRoot'));
    const abs = await this.resolveForWrite(relPath);
    await this.guard.check(abs, 'write');
    // 目标是目录的拒：改名换不掉目录
    const existing = await stat(abs).catch(() => undefined);
    if (existing?.isDirectory()) throw new TextError(t('overwriteDirectory'));
    await mkdir(dirname(abs), { recursive: true });
    // 防崩溃、并发半写损坏关键持久化（users.json、scheduler-jobs 等）。改名后目标继承临时文件的权限位：凭据一律 0600；覆盖
    // 已有文件时沿用它的权限位，否则可执行脚本写一次就从 755 掉到 644；其余按默认。权限位在建临时文件时就给上，内容从不以更宽的
    // 权限落盘；chmod 再对齐被 umask 收窄的部分（只会比给定的窄），打在临时文件上而非改名后的目标，避开两步之间的窗口，失败不
    // 拖累写入本身
    await atomicWrite(abs, data, options?.secret ? 0o600 : existing ? existing.mode & 0o777 : undefined);
    this.logger.info(`storage.write ${toUri(this.root.name, relPath)} size=${Buffer.byteLength(data)}`);
  }

  async rename(uri: string, newName: string): Promise<string> {
    if (!newName || newName.includes('/') || newName.includes('\\') || newName === '.' || newName === '..') {
      throw new TextError(t('badFileName'));
    }
    const relPath = this.parseSelfUri(uri);
    this.requirePermission('writable');
    if (!relPath) throw new TextError(t('renameRoot'));
    const abs = await this.resolveExisting(relPath);
    const newRel = normalizeRelPath(`${dirname(relPath) === '.' ? '' : dirname(relPath)}/${newName}`);
    const target = await this.resolveForWrite(newRel);
    await this.guard.check(abs, 'write', true);
    await this.guard.check(target, 'write');
    try {
      await lstat(target);
      throw new TextError(t('nameExists'));
    } catch (err) {
      if ((err as NodeJS.ErrnoException).code !== 'ENOENT') throw err;
    }
    await rename(abs, target);
    this.logger.info(`storage.rename ${toUri(this.root.name, relPath)} -> ${toUri(this.root.name, newRel)}`);
    return toUri(this.root.name, newRel);
  }

  /**
   * 移动/重命名到完整目标路径（可跨目录，须同根）。自动建目标父目录，目标已存在拒绝。
   * parseSelfUri 对两端都校验根归属——跨根天然被拒；resolveExisting/resolveForWrite
   * 各自 isInside 约束在根内——宿主绝对路径与 `..` 逃逸都被挡（与其它写操作同防护）。
   */
  async move(fromUri: string, targetUri: string): Promise<string> {
    const fromRel = this.parseSelfUri(fromUri);
    const toRel = this.parseSelfUri(targetUri); // 跨根 → root 不匹配抛错
    this.requirePermission('writable');
    if (!fromRel) throw new TextError(t('moveRoot'));
    if (!toRel) throw new TextError(t('targetRoot'));
    const absFrom = await this.resolveExisting(fromRel);
    const absTo = await this.resolveForWrite(toRel);
    await this.guard.check(absFrom, 'write', true);
    await this.guard.check(absTo, 'write');
    try {
      await lstat(absTo);
      throw new TextError(t('targetExists'));
    } catch (err) {
      if ((err as NodeJS.ErrnoException).code !== 'ENOENT') throw err;
    }
    await mkdir(dirname(absTo), { recursive: true }); // 自动建目标父目录（同 writeFile 语义）
    await rename(absFrom, absTo); // fs.rename：原子、跨目录、零拷贝
    this.logger.info(`storage.move ${toUri(this.root.name, fromRel)} -> ${toUri(this.root.name, toRel)}`);
    return toUri(this.root.name, toRel);
  }

  /**
   * 递归创建目录（自动建缺失父目录；已存在则幂等）。resolveForWrite 约束在根内
   * （宿主绝对路径 / `..` 逃逸 / symlink 都被挡），与其它写操作同防护。
   */
  async mkdir(uri: string): Promise<string> {
    const relPath = this.parseSelfUri(uri);
    this.requirePermission('writable');
    if (!relPath) throw new TextError(t('rootExists'));
    const abs = await this.resolveForWrite(relPath);
    await this.guard.check(abs, 'write');
    await mkdir(abs, { recursive: true }); // recursive：建全路径；已存在则 no-op（幂等）
    this.logger.info(`storage.mkdir ${toUri(this.root.name, relPath)}`);
    return toUri(this.root.name, relPath);
  }

  async delete(uri: string): Promise<void> {
    const relPath = this.parseSelfUri(uri);
    this.requirePermission('deletable');
    if (!relPath) throw new TextError(t('deleteRoot'));
    const abs = await this.resolveExisting(relPath);
    // `sub/..` 这类解析回根本身的路径同样是删根——上面的字面空路径守卫挡不住
    // （isInside 对 rel==='' 判内、normalizeRelPath 不中和 `..`）。
    if (abs === (await realpath(this.root.realPath))) throw new TextError(t('deleteRoot'));
    await this.guard.check(abs, 'write', true);
    await rm(abs, { recursive: true, force: false });
    this.logger.info(`storage.delete ${toUri(this.root.name, relPath)}`);
  }

  async resolveLocalPath(uri: string, access: 'read' | 'write' | 'delete' = 'read'): Promise<string> {
    const relPath = this.parseSelfUri(uri);
    const permission = access === 'delete' ? 'deletable' : access === 'write' ? 'writable' : 'readable';
    this.requirePermission(permission);
    const abs = access === 'write' ? await this.resolveForWrite(relPath) : await this.resolveExisting(relPath);
    // 以写、删的方式交出目录时连子树一起查。以读的方式交出目录（命令的工作目录等）不查子树：拿到目录的工具
    // 本来就能按绝对路径读任何文件，挡它们靠沙箱的拒读清单，在这里拒只会让数据目录的上级目录用不了
    await this.guard.check(abs, access === 'read' ? 'read' : 'write', access !== 'read');
    this.logger.debug(`storage.resolveLocalPath ${toUri(this.root.name, relPath)} access=${access}`);
    return abs;
  }

  /**
   * 监听某个 URI 下的变化。基于 fs.watch + 50ms 去抖。
   *
   * - 目录 URI：尝试 recursive 监听整个子树；若平台不支持 recursive，降级为只监听该目录顶层（warn）。
   * - 文件 URI：监听其父目录并按文件名过滤（只报该文件的事件；不直接 watch 文件本身，见实现处说明）。
   * - 事件路径会归一化为相对该 URI 的 storage URI 路径并去抖（同一相对路径 50ms 内只触发一次）。
   */
  watch(uri: string, listener: StorageWatchListener): StorageUnwatch {
    const relPath = this.parseSelfUri(uri);
    this.requirePermission('readable');
    const absBase = resolve(this.root.realPath, normalizeRelPath(relPath));
    if (!isInside(this.root.realPath, absBase)) {
      throw new TextError(t('badPath'));
    }

    const debounceMs = 50;
    const pending = new Map<string, NodeJS.Timeout>();
    let closed = false;

    const emit = (eventRelToRoot: string): void => {
      if (closed) return;
      const norm = normalizeRelPath(eventRelToRoot).replace(/\\/g, '/');
      const existing = pending.get(norm);
      if (existing) clearTimeout(existing);
      const timer = setTimeout(() => {
        pending.delete(norm);
        if (closed) return;
        const event: StorageWatchEvent = {
          type: 'change',
          uri: toUri(this.root.name, norm),
          path: norm,
        };
        try {
          listener(event);
        } catch (err) {
          this.logger.warn(`storage.watch listener 抛错 ${event.uri}: ${err}`);
        }
      }, debounceMs);
      pending.set(norm, timer);
    };

    let watcher: FSWatcher;
    const baseRelToRoot = normalizeRelPath(relPath);
    // 文件 URI：监听父目录并按文件名过滤，不直接 watch 文件本身——后者回调给的 filename 是文件自己的
    // 名字（拼到 baseRelToRoot 后路径翻倍），且绑定 inode，原子写（临时文件 rename 覆盖）之后再无事件
    const fileName = statSync(absBase).isFile() ? basename(absBase) : null;
    const handle = (filename: string | Buffer | null): void => {
      const name = !filename ? null : typeof filename === 'string' ? filename : filename.toString('utf8');
      if (fileName !== null) {
        if (name === null || name === fileName) emit(baseRelToRoot);
        return;
      }
      if (name === null) {
        emit(baseRelToRoot);
        return;
      }
      // fs.watch 给的 filename 是相对被监听路径的相对路径
      const rel = baseRelToRoot ? `${baseRelToRoot}/${name.split(sep).join('/')}` : name.split(sep).join('/');
      emit(rel);
    };

    try {
      watcher =
        fileName !== null
          ? fsWatch(dirname(absBase), (_event, filename) => handle(filename))
          : fsWatch(absBase, { recursive: true }, (_event, filename) => handle(filename));
      this.logger.debug(
        `storage.watch ${toUri(this.root.name, baseRelToRoot)} ${fileName !== null ? '(file)' : '(recursive)'}`,
      );
    } catch (err) {
      const code = (err as NodeJS.ErrnoException).code;
      if (code === 'ERR_FEATURE_UNAVAILABLE_ON_PLATFORM') {
        this.logger.warn(`storage.watch 当前平台不支持 recursive，仅监听顶层: ${toUri(this.root.name, baseRelToRoot)}`);
        watcher = fsWatch(absBase, (_event, filename) => handle(filename));
      } else {
        throw err;
      }
    }

    watcher.on('error', e => this.logger.warn(`storage.watch 错误 ${toUri(this.root.name, baseRelToRoot)}: ${e}`));

    // 调用方先退订时撤销登记；已关闭的提供者上登记会就地执行，此时 offDispose 尚未赋值
    let offDispose: (() => void) | undefined;
    const unwatch = (): void => {
      if (closed) return;
      closed = true;
      offDispose?.();
      for (const timer of pending.values()) clearTimeout(timer);
      pending.clear();
      try {
        watcher.close();
      } catch {
        // ignore
      }
      this.logger.debug(`storage.watch 已停止 ${toUri(this.root.name, baseRelToRoot)}`);
    };
    offDispose = this.onDispose(unwatch, `storage.watch ${toUri(this.root.name, baseRelToRoot)}`);
    return unwatch;
  }

  // ---- 内部 ----

  private parseSelfUri(uri: string): string {
    const { root, relPath } = parseUri(uri);
    if (root !== this.root.name) {
      throw new TextError(t('otherRoot', { root, name: this.root.name }));
    }
    return relPath;
  }

  private requirePermission(permission: 'readable' | 'writable' | 'deletable'): void {
    if (!this.root[permission]) {
      throw new TextError(t('notAllowed', { name: this.root.name, permission }));
    }
  }

  private async resolveExisting(relPath: string): Promise<string> {
    const lexical = resolve(this.root.realPath, normalizeRelPath(relPath));
    if (!isInside(this.root.realPath, lexical)) throw new TextError(t('badPath'));
    const resolved = await realpath(lexical);
    if (!isInside(this.root.realPath, resolved)) throw new TextError(t('badPath'));
    return resolved;
  }

  private async resolveForWrite(relPath: string): Promise<string> {
    const normalized = normalizeRelPath(relPath);
    const lexical = resolve(this.root.realPath, normalized);
    if (!isInside(this.root.realPath, lexical)) throw new TextError(t('badPath'));
    const existingParent = await this.findExistingParent(dirname(lexical));
    const parent = await realpath(existingParent);
    if (!isInside(this.root.realPath, parent)) throw new TextError(t('badPath'));
    try {
      const target = await lstat(lexical);
      if (target.isSymbolicLink()) throw new TextError(t('symlink'));
    } catch (err) {
      if ((err as NodeJS.ErrnoException).code !== 'ENOENT') throw err;
    }
    return lexical;
  }

  private async findExistingParent(absPath: string): Promise<string> {
    let current = absPath;
    while (true) {
      try {
        const s = await lstat(current);
        if (!s.isDirectory()) throw new TextError(t('parentNotDirectory'));
        return current;
      } catch (err) {
        if ((err as NodeJS.ErrnoException).code !== 'ENOENT') throw err;
        const parent = dirname(current);
        if (parent === current) throw err;
        current = parent;
      }
    }
  }

  private async statFromAbs(abs: string, relPath: string): Promise<StorageStat> {
    const s = await stat(abs);
    const path = normalizeRelPath(relPath || relative(this.root.realPath, abs));
    return {
      name: basename(abs),
      path,
      uri: toUri(this.root.name, path),
      isDirectory: s.isDirectory(),
      size: s.size,
      mtime: s.mtime.toISOString(),
      birthtime: s.birthtime.toISOString(),
      ext: s.isDirectory() ? '' : extname(abs).toLowerCase(),
    };
  }

  private publicRoot(): StorageRootInfo {
    const { realPath: _realPath, ...info } = this.root;
    return info;
  }
}

/** 原子写：先写同目录下的临时文件再改名换上（同分区原子覆盖），崩溃与并发都不会留下半份。权限位见调用处 */
async function atomicWrite(abs: string, data: string | Buffer, mode: number | undefined): Promise<void> {
  // 随机段避免同进程同毫秒并发写同一路径撞出同名 tmp（一方 rename 后另一方 ENOENT，或串写对方内容）
  const tmp = `${abs}.tmp.${process.pid}.${Date.now()}.${randomBytes(4).toString('hex')}`;
  try {
    await writeFile(tmp, data, { mode });
    if (mode !== undefined) await chmod(tmp, mode).catch(() => {});
    await rename(tmp, abs);
  } catch (err) {
    await rm(tmp, { force: true }).catch(() => {});
    throw err;
  }
}

/** 路径本身（不跟随最后一段的链接）的信息；不存在时为 undefined */
async function lstatOf(path: string): Promise<Stats | undefined> {
  try {
    return await lstat(path);
  } catch (err) {
    if ((err as NodeJS.ErrnoException).code === 'ENOENT') return undefined;
    throw err;
  }
}

function localEntry(name: string, path: string, s: Stats): LocalEntry {
  const isDirectory = s.isDirectory();
  return {
    name,
    path,
    isDirectory,
    size: isDirectory ? 0 : s.size,
    mtime: s.mtime.toISOString(),
    ext: isDirectory ? '' : extname(name).toLowerCase(),
  };
}

/**
 * 按一张触及凭据开的本机文件视图（契约见 api-storage 的 LocalFiles）。路径先取真实路径再交凭据判，读写的就是判过的那个路径：
 * 判过之后路径里哪一级换成了链接，读的跟随它重取、再判，写的落点按上级的真实路径取，最后一段是链接时写入拒、移动与删除动的是
 * 链接本身
 */
class LocalView implements LocalFiles {
  constructor(
    private readonly credential: ReachCredential,
    private readonly guard: HostFileGuard,
    private readonly logger: Logger,
    private readonly services: Services,
  ) {}

  async list(path: string): Promise<LocalEntry[]> {
    const dir = await this.readable(path);
    if (!(await stat(dir)).isDirectory()) throw new TextError(t('notDirectory'));
    const entries: LocalEntry[] = [];
    for (const name of await readdir(dir)) {
      const child = join(dir, name);
      // 断掉的链接、读不了的跳过；跟随链接后读不得的（拒读清单里的、指到范围外的）不列
      const real = await realpath(child).catch(() => undefined);
      if (real === undefined || !(await this.credential.allows('read', real))) continue;
      const s = await stat(real).catch(() => undefined);
      if (s) entries.push(localEntry(name, child, s));
    }
    return entries.sort((a, b) =>
      a.isDirectory !== b.isDirectory ? (a.isDirectory ? -1 : 1) : a.name.localeCompare(b.name),
    );
  }

  async stat(path: string): Promise<LocalStat> {
    const real = await this.readable(path);
    const s = await stat(real);
    return { ...localEntry(basename(real), real, s), birthtime: s.birthtime.toISOString() };
  }

  async readFile(path: string, encoding?: BufferEncoding): Promise<string | Buffer> {
    const real = await this.readable(path);
    if ((await stat(real)).isDirectory()) throw new TextError(t('readDirectory'));
    return encoding ? readFile(real, encoding) : readFile(real);
  }

  async createReadStream(path: string) {
    const real = await this.readable(path);
    if ((await stat(real)).isDirectory()) throw new TextError(t('readDirectory'));
    return createReadStream(real);
  }

  async writeFile(path: string, data: string | Buffer, options?: { readonly exclusive?: true }): Promise<string> {
    const target = await landing(path);
    const existing = await lstatOf(target);
    if (existing?.isSymbolicLink()) throw new TextError(t('symlink'));
    if (existing?.isDirectory()) throw new TextError(t('overwriteDirectory'));
    await this.permit(target);
    await this.guard.check(target, 'write');
    if (existing && options?.exclusive) throw new TextError(t('targetExists'));
    await this.snapshot(target, 'write');
    await mkdir(dirname(target), { recursive: true });
    // 覆盖已有文件时沿用它的权限位，否则可执行脚本写一次就从 755 掉到 644
    await atomicWrite(target, data, existing ? existing.mode & 0o777 : undefined);
    this.logger.info(`storage.local.write ${target} size=${Buffer.byteLength(data)}`);
    return target;
  }

  async move(from: string, to: string): Promise<{ from: string; to: string }> {
    const source = await landing(from);
    const target = await landing(to);
    await lstat(source);
    await this.permit(source, true);
    await this.permit(target, true);
    await this.guard.check(source, 'write', true);
    await this.guard.check(target, 'write');
    if (await lstatOf(target)) throw new TextError(t('targetExists'));
    await mkdir(dirname(target), { recursive: true });
    await this.snapshot(source, 'rename', target);
    await rename(source, target);
    this.logger.info(`storage.local.move ${source} -> ${target}`);
    return { from: source, to: target };
  }

  async mkdir(path: string): Promise<string> {
    const target = await landing(path);
    await this.permit(target);
    await this.guard.check(target, 'write');
    await mkdir(target, { recursive: true });
    this.logger.info(`storage.local.mkdir ${target}`);
    return target;
  }

  async delete(path: string): Promise<string> {
    const target = await landing(path);
    await lstat(target);
    await this.permit(target, true);
    await this.guard.check(target, 'write', true);
    await this.snapshot(target, 'delete');
    await rm(target, { recursive: true, force: false });
    this.logger.info(`storage.local.delete ${target}`);
    return target;
  }

  /** 读的路径：跟随链接取真实路径，凭据此刻许读，不是密钥文件 */
  private async readable(path: string): Promise<string> {
    const real = await realpath(absolute(path));
    if (!(await this.credential.allows('read', real))) throw new TextError(t('localReadRefused', { path: real }));
    await this.guard.check(real, 'read');
    return real;
  }

  /** 凭据此刻许写这个落点；whole 为整个换掉它（移动的两端、删除） */
  private async permit(target: string, whole?: true): Promise<void> {
    if (!(await this.credential.allows('write', target, whole)))
      throw new TextError(t('localWriteRefused', { path: target }));
  }

  /** 懒解析 checkpoint 服务，在场就调 beforeMutate：写入是否处在回合里、要不要快照由它判断 */
  private async snapshot(path: string, op: 'write' | 'delete' | 'rename', toPath?: string): Promise<void> {
    // 动态查而不写进 uses：checkpoint 自己要用存储，声明它会让两者互为依赖。动态查到的不算声明依赖，
    // 与这里需要的语义一致（快照能力有就用、没有就直接落盘，不设激活闸）。
    const cp = this.services.get(checkpoint);
    if (!cp) return;
    await cp.beforeMutate(
      path,
      op,
      async () => {
        // 只有「目录」与「文件不存在」才返回 null —— checkpoint 据此判定为本回合新建。
        // 其余读取失败（EACCES / EMFILE / 超过单次 readFile 上限…）必须抛出去：压成 null
        // 会让一个回合开始前就存在、且没有任何备份的文件被记成 write-new，回滚时直接删掉。
        let s: Stats;
        try {
          s = await stat(path);
        } catch (err) {
          if ((err as NodeJS.ErrnoException).code === 'ENOENT') return null;
          throw err;
        }
        if (s.isDirectory()) return null;
        return { data: await readFile(path), size: s.size };
      },
      toPath,
    );
  }
}

/** 只收绝对路径 */
function absolute(path: string): string {
  if (!isAbsolute(path)) throw new TextError(t('notAbsolute', { path }));
  return path;
}

/** 写的落点：上级目录的真实路径（还不存在的从最近的已存在的上级取）接上最后一段，最后一段不跟随 */
async function landing(path: string): Promise<string> {
  const abs = absolute(path);
  return join((await identify(dirname(abs))).real, basename(abs));
}

/**
 * 本插件登记的唯一一个 storage 提供者：按 URI 的根名分给各根的 {@link ScopedStorageService}。根表在登记之前就建好，
 * 依赖方激活时所有根都在。根名不认识时同步抛错并列出已有的根
 */
class LocalStorage implements StorageService {
  constructor(
    private readonly roots: ReadonlyMap<string, ScopedStorageService>,
    private readonly guard: HostFileGuard,
    private readonly logger: Logger,
    private readonly services: Services,
  ) {}

  private route(uri: string): ScopedStorageService {
    const { root } = parseUri(uri);
    const scoped = this.roots.get(root);
    if (!scoped) {
      const names = [...this.roots.keys()];
      throw new TextError(
        names.length > 0 ? t('unknownRoot', { root, roots: names.join(', ') }) : t('unknownRootNone', { root }),
      );
    }
    return scoped;
  }

  listRoots(): StorageRootInfo[] {
    return [...this.roots.values()].flatMap(scoped => scoped.listRoots());
  }
  list(uri: string) {
    return this.route(uri).list(uri);
  }
  stat(uri: string) {
    return this.route(uri).stat(uri);
  }
  readFile(uri: string, encoding?: BufferEncoding) {
    return this.route(uri).readFile(uri, encoding);
  }
  readFileRange(uri: string, start: number, end: number) {
    return this.route(uri).readFileRange(uri, start, end);
  }
  createReadStream(uri: string) {
    return this.route(uri).createReadStream(uri);
  }
  writeFile(uri: string, data: string | Buffer, options?: StorageWriteOptions) {
    return this.route(uri).writeFile(uri, data, options);
  }
  rename(uri: string, newName: string) {
    return this.route(uri).rename(uri, newName);
  }
  /** 只在同一个根里移动：目标的根由那个根自己核对 */
  move(fromUri: string, toUri: string) {
    return this.route(fromUri).move(fromUri, toUri);
  }
  mkdir(uri: string) {
    return this.route(uri).mkdir(uri);
  }
  delete(uri: string) {
    return this.route(uri).delete(uri);
  }
  resolveLocalPath(uri: string, access?: 'read' | 'write' | 'delete') {
    return this.route(uri).resolveLocalPath(uri, access);
  }
  watch(uri: string, listener: StorageWatchListener) {
    return this.route(uri).watch(uri, listener);
  }
  local(credential: ReachCredential): LocalFiles {
    if (!isReachCredential(credential)) throw new TextError(t('noCredential'));
    return new LocalView(credential, this.guard, this.logger, this.services);
  }
}

async function createRoot(
  dataDir: string,
  name: string,
  label: string,
  kind: string,
  rootPath: string,
  options: Omit<StorageRootInfo, 'name' | 'label' | 'kind'>,
): Promise<RootDefinition> {
  // 相对路径按数据目录解析：进程的 cwd 不带语义
  const abs = resolve(dataDir, rootPath);
  // path 已是文件系统根（'/'）等存在的目录时不需要创建；其它情况 mkdir -p
  if (rootPath !== '/') {
    await mkdir(abs, { recursive: true });
  }
  return {
    name,
    label,
    kind,
    realPath: await realpath(abs),
    ...options,
  };
}

const ROOT_NAME_RE = /^[a-zA-Z][a-zA-Z0-9_-]*$/;

/** 按一条根配置建目录、解析真实路径并打注册日志；失败时告警并返回 undefined */
async function openRoot(
  dataDir: string,
  item: RootEntryConfig & { path: string },
  logger: Logger,
): Promise<RootDefinition | undefined> {
  const { name } = item;
  try {
    const root = await createRoot(dataDir, name, item.label || name, item.kind || 'custom', item.path, {
      browsable: item.browsable === true,
      readable: item.readable !== false,
      writable: item.writable === true,
      deletable: item.deletable === true,
    });
    // 按路径**深度**判定，不按字符串长度：`/x` 只是个普通目录却因为长度 2 被误报，
    // 而 `/etc`（长度 4）这种真该提醒的反而漏报。深度 ≤ 1 才是「根或根下一层」。
    // 这只影响日志级别与提示文案，不参与任何 grant/deny —— 能访问什么由 realPath
    // 加根的 read/write/delete 位决定，与本判断无关。
    const depth = root.realPath.split('/').filter(Boolean).length;
    const isHostScope = depth <= 1;
    const log = isHostScope ? logger.warn.bind(logger) : logger.info.bind(logger);
    log(
      `root ${name}:/ -> ${root.realPath}` +
        ` (browsable=${root.browsable} read=${root.readable} write=${root.writable} delete=${root.deletable})` +
        (isHostScope ? '  注意：该根接近/等于文件系统根，agent 通过此根可访问宿主机大量文件' : ''),
    );
    return root;
  } catch {
    logger.warn(`root ${name} 注册失败，请检查 path 与目录权限`);
    return undefined;
  }
}

/**
 * 从已校验的 roots 构造用户根；空数组时注册默认的 workspace 根。没写 path 的项指向默认工作区目录。与内部根同名的项跳过并
 * 告警，告警里写明配置的路径与内部根实际指向的位置：升级前把 data、tmp 等根指到别处的配置，那里的数据要搬过去。
 */
async function buildRoots(
  paths: HostPaths,
  parsedRoots: RootEntryConfig[],
  internal: ReadonlyMap<string, string>,
  logger: Logger,
): Promise<RootDefinition[]> {
  let entries = parsedRoots.slice();
  if (entries.length === 0) {
    logger.warn('storage roots 配置为空，将注册默认根 workspace');
    entries = DEFAULT_ROOTS.slice();
  }

  const out: RootDefinition[] = [];
  const seen = new Set<string>();
  for (const item of entries) {
    const name = item.name.trim();
    const path = item.path?.trim() || join(paths.data, 'workspace');
    if (!name) {
      logger.warn('roots 跳过无效项：name 为空');
      continue;
    }
    if (!ROOT_NAME_RE.test(name)) {
      logger.warn('roots 跳过非法根名（仅允许字母/数字/下划线/连字符，且需以字母开头）');
      continue;
    }
    const internalPath = internal.get(name);
    if (internalPath !== undefined) {
      logger.warn(
        `roots 跳过 ${name}（配置的 path：${path}）：与插件内部根同名，${name}:/ 指向 ${internalPath}；` +
          '配置里的这一项可以删掉，原来放在别处的数据要搬到这里',
      );
      continue;
    }
    if (seen.has(name)) {
      logger.warn(`roots 跳过重复根名 ${name}`);
      continue;
    }
    seen.add(name);
    const root = await openRoot(paths.data, { ...item, name, path }, logger);
    if (root) out.push(root);
  }
  return out;
}

const uses = { provide, services, logger, lifecycle, config, paths: hostPaths, doctor: optional(doctor) };

export default definePlugin({
  name: PLUGIN_NAME,
  displayName: t('displayName'),
  subsystem: 'storage',
  configSchema,
  uses,
  async apply(caps) {
    const logger = caps.logger.use.child('storage');
    const cfg = parseConfig(configSchema, caps.config.use, logger);
    const paths = caps.paths.use;
    const guard = new HostFileGuard({ secrets: paths.secrets, config: paths.config });
    const internal = internalRoots(paths);
    const roots = await buildRoots(paths, cfg.roots, new Map(internal.map(r => [r.name, r.path])), logger);
    // 插件自己的数据都在内部根里；用户根一个都没有时只是缺了文件工具的工作根，照常提供存储
    if (roots.length === 0) logger.warn('没有可用的用户根（文件工具的工作根），请检查 roots 配置');
    for (const item of internal) {
      const root = await openRoot(paths.data, item, logger);
      if (root) roots.push(root);
    }

    // 全部根就绪之后整体登记一个提供者，根在它内部路由：依赖方激活时就看得到每一个根
    const scoped = new Map<string, ScopedStorageService>();
    for (const root of roots) {
      if (!root.readable && !root.writable && !root.deletable) {
        logger.warn(`root ${root.name} 没有任何权限位，跳过注册`);
        continue;
      }
      scoped.set(root.name, new ScopedStorageService(root, guard, logger, caps.lifecycle.use.onDispose));
    }
    caps.provide.use(storage, new LocalStorage(scoped, guard, logger, caps.services.use), { label: t('provideLabel') });

    // 诊断检查项：探测每个 writable root 是否真的可写。
    // 由 storage 插件按全部根（含内部根）上报，而非 doctor 硬编码 fs.data：
    // 按根上报才能反映用户自定义根（如 host:/、project_x）的真实状态。
    caps.doctor.use.registerCheck({
      id: 'storage.roots',
      category: 'filesystem',
      async run() {
        const targets = roots.filter(r => r.writable);
        if (targets.length === 0) {
          return { id: 'storage.roots', category: 'filesystem', level: 'warn', message: t('noWritableRoots') };
        }
        const results: CheckResult[] = [];
        for (const root of targets) {
          results.push(await probeRootWritable(root.name, root.realPath));
        }
        return results;
      },
    });
  },
});

/** 探测某个根目录是否可写：在根下写一个临时文件并立即删除 */
async function probeRootWritable(rootName: string, dir: string): Promise<CheckResult> {
  const id = `storage.roots.${rootName}`;
  try {
    await mkdir(dir, { recursive: true });
    const probe = resolve(dir, `.doctor-probe-${process.pid}-${Date.now()}`);
    await writeFile(probe, 'ok');
    await stat(probe);
    await unlink(probe);
    return { id, category: 'filesystem', level: 'ok', message: t('rootWritable', { name: rootName, dir }) };
  } catch (err) {
    return {
      id,
      category: 'filesystem',
      level: 'error',
      message: t('rootNotWritable', { name: rootName, dir }),
      detail: textOf(err),
    };
  }
}
