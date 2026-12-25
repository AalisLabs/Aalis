import type { BigIntStats, Stats } from 'node:fs';
import {
  chmod,
  type FileHandle,
  lstat,
  mkdir,
  open,
  readdir,
  readFile,
  readlink,
  realpath,
  rename,
  rm,
  rmdir,
  stat,
  unlink,
  writeFile,
} from 'node:fs/promises';
import { basename, dirname, extname, isAbsolute, join, relative, resolve, sep } from 'node:path';
import { Readable } from 'node:stream';
import { checkpoint } from '@aalis/api-checkpoint';
import { type CheckResult, doctor } from '@aalis/api-doctor';
import { type HostPaths, hostPaths } from '@aalis/api-host-paths';
import { foldPath, foldsCase, isReachCredential, type ReachCredential, stagedName } from '@aalis/api-reach';
import {
  type LocalEntry,
  type LocalFiles,
  type LocalItem,
  type LocalStat,
  type MutationOutcome,
  type MutationReader,
  type MutationRecorder,
  type RenewedFile,
  readLocalFileWithin,
  STORAGE_ROOTS,
  type StorageEntry,
  type StorageListResult,
  type StorageReadStreamResult,
  type StorageRoot,
  type StorageService,
  type StorageStat,
  type StorageUnwatch,
  type StorageWatchEvent,
  type StorageWatchListener,
  type StorageWriteOptions,
  storage,
} from '@aalis/api-storage';
import type {} from '@aalis/api-webui'; // 加载插件定义的 subsystem 字段声明
import { definePlugin, type Logger, lifecycle, logger, optional, provide, type Services, services } from '@aalis/core';
import { TextError, textOf } from '@aalis/schema-i18n';
import { diskAnswers } from '@aalis/util-node-content-dirs';
import { atEntry, entryName, inDir, openToRead, removeTree } from '@aalis/util-node-nofollow';
import { t } from './texts.js';
import { watchPath } from './watch.js';

const PLUGIN_NAME = '@aalis/plugin-storage-local';
/**
 * 列目录时一批同时取属性的项数。一个目录可以有上万项：逐项等着取，列一次要零点几秒；一次全发出去又会同时排上万个文件系统调用。
 * 取属性在 Node 的文件线程池里排队，量过 4、8、16、32、64 项一批，16 起不再变快
 */
const LIST_STATS = 16;
/** 移到不批就写不了的位置时，一批同时另写几个文件。读写同样在文件线程池里排队，量过 1、4、8、16、32 个一批，16 起不再变快 */
const RENEW_FILES = 16;

/**
 * 这个插件不是沙箱。它做五件事：
 *
 * 1. 给数据目录下的几个目录起稳定的名字（api-storage 的 STORAGE_ROOTS，位置见 {@link rootPaths}），让上层用 URI
 *    表示文件，避免到处写宿主机绝对路径。
 * 2. 在每条 API 内对 `..` 穿越做规范化与校验，防止"workspace:/../../etc/passwd"
 *    这类逻辑越界 bug。
 * 3. 写、建目录、移动、删与按流读各记一行 info 日志，作为统一审计点；存储地址的列目录、取属性与整份读只抽样记 debug，按区间读与本机
 *    文件视图的读不记。
 * 4. 存储地址的各方法上宿主控制文件的执行点兜底：不管经哪个根进来，密钥文件读写都拒，主配置拒写（见 {@link HostFileGuard}）。
 * 5. 按触及凭据开本机文件视图（{@link LocalView}）：文件工具按真实路径读写，每次操作只按凭据再核一次，改动交检查点。
 *
 * 它无法阻止子进程在拿到 cwd 之后访问 OS 用户可访问的任何文件——
 * 这种隔离只能靠 OS 用户权限、容器或 OS 级沙箱。
 */

/**
 * 各根的位置都由本插件定，在宿主给的数据目录下；logs 是宿主自己的日志目录，取自 host-paths。
 * - data：插件状态（数据库、向量库、checkpoint、会话……），映射到 state/。
 * - pluginData：各插件的私有目录 state/plugins。
 * - tmp、cache：临时区与缓存；logs：runtime 写文件日志的目录，只读。
 * - places：聊天窗口的文件夹，各窗口在它下面各占一个目录；是给她干活的地方，改动照工作区记。
 * - self：存下来就会自己生效、owner 与她都会读改的内容（人设、技能等），各插件经 api-storage 的 content 在里面按目录名分开。
 *   原来按用途分开的人设卡、技能、工作流定义三个根合成了这一个，self:/persona/../skills/x 仍在 self 根里：一个插件的路径
 *   拼接失误能碰到另一个插件的内容，这层隔离是有意放弃的。
 * - workspace：默认工作区。
 * - attachments：会话收发与产生的附件，各会话在它下面各占一个目录；不放令牌与审计，界面能签发下载句柄。
 */
function rootPaths(paths: HostPaths): Record<StorageRoot, string> {
  const state = join(paths.data, 'state');
  return {
    data: state,
    pluginData: join(state, 'plugins'),
    tmp: join(paths.data, 'tmp'),
    cache: join(paths.data, 'cache'),
    places: join(paths.data, 'places'),
    logs: paths.logs,
    self: join(paths.data, 'self'),
    workspace: join(paths.data, 'workspace'),
    attachments: join(paths.data, 'attachments'),
  };
}

/** 一个根：名字与目录的真实路径；只有 logs 不可写 */
interface Root {
  name: StorageRoot;
  realPath: string;
  writable: boolean;
}

function isInside(parent: string, child: string): boolean {
  const rel = relative(parent, child);
  return rel === '' || (rel !== '..' && !rel.startsWith(`..${sep}`) && !isAbsolute(rel));
}

function normalizeRelPath(relPath: string): string {
  return relPath.replace(/^\/+/, '');
}

function toUri(root: string, relPath: string): string {
  const normalized = relPath.replace(/\\/g, '/');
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
 * 存储地址的各方法上宿主控制文件的执行点兜底：密钥文件读写都拒，主配置拒写。本机文件视图不经它：那里读写这两个文件按凭据判，
 * 批了就做得到。不管目标经哪个根进来都查：
 * - 文件本身：按 (dev, ino) 比，硬链接与符号链接都挡得住；文件还不存在时按真实路径比（按 api-reach 的 foldPath 折叠后比，
 *   macOS 与 Windows 的卷默认不分大小写），落在控制文件路径之下的也拒（不许把它建成目录）；
 *   ino 按 bigint 取：Windows 的 64 位文件 ID 转成 number 会丢低位，不同文件可能撞号；
 * - 整个子树：删除一个目录，或以写的方式把目录的本地路径交给别的工具时，按目录身份 (dev, ino)
 *   看它是不是控制文件的祖先目录。按身份而不按路径比：macOS 的 firmlink 与 bind mount 给同一个目录不同的路径。指到目录的
 *   链接不查子树：删的是链接本身。
 * 控制文件每次现查：主配置保存时整份换掉，inode 会变。
 */
class HostFileGuard {
  constructor(private readonly files: { secrets: string; config: string }) {}

  /**
   * `read`：读内容（只挡密钥文件）；`write`：写、删、建目录（两个都挡）；`subtree`：目标本身是目录（不是指到目录的链接）时连子树
   * 一起查。
   */
  async check(abs: string, mode: 'read' | 'write', subtree = false): Promise<void> {
    const guarded = mode === 'read' ? [this.files.secrets] : [this.files.secrets, this.files.config];
    const target = await identify(abs);
    // 子树只对目录本身查：最后一段是链接时删的是链接，它指到的子树不动
    const directory = subtree && (await lstatOf(abs))?.isDirectory() ? target.stat : undefined;
    for (const file of guarded) {
      const control = await identify(file);
      const sameFile =
        target.stat !== undefined &&
        control.stat !== undefined &&
        target.stat.dev === control.stat.dev &&
        target.stat.ino === control.stat.ino;
      // 含路径相同（isInside 对同一路径判内）
      const underControl = isInside(foldPath(control.real), foldPath(target.real));
      const containsControl = directory !== undefined && (await ancestorIds(control.real)).has(idOf(directory));
      if (sameFile || underControl) {
        // 读时只查密钥文件：主配置只在写时拦
        if (file !== this.files.secrets) throw new TextError(t('writeConfig'));
        throw new TextError(t(mode === 'read' ? 'readSecrets' : 'writeSecrets'));
      }
      if (containsControl) throw new TextError(t('containsControl'));
    }
  }
}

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
 * 一个根的存储操作：不可写的根（logs）写、删一律拒。不单独登记：{@link LocalStorage} 按 URI 的根名分给它。
 */
class ScopedStorageService implements StorageService {
  constructor(
    private readonly root: Root,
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
   * 这里用时间窗口去重，保留首次/边界事件，过滤密集重复。
   * write/delete/download 保持原样（频次低 + 有审计价值）。
   */
  private readonly recentLogAt = new Map<string, number>();
  private static readonly LOG_DEDUP_MS = 1000;
  private static readonly LOG_DEDUP_MAX = 512;

  private debugSampled(key: string, msg: string): void {
    const now = Date.now();
    const last = this.recentLogAt.get(key);
    if (last !== undefined && now - last < ScopedStorageService.LOG_DEDUP_MS) return;
    // 表按最近一次记下的先后排（再记时先删再放到末尾）：超出上限时从头清过期的，碰到没过期的就停，后面的都比它新
    this.recentLogAt.delete(key);
    if (this.recentLogAt.size >= ScopedStorageService.LOG_DEDUP_MAX) {
      const cutoff = now - ScopedStorageService.LOG_DEDUP_MS;
      for (const [k, v] of this.recentLogAt) {
        if (v >= cutoff) break;
        this.recentLogAt.delete(k);
      }
    }
    this.recentLogAt.set(key, now);
    this.logger.debug(msg);
  }

  async list(uri: string): Promise<StorageListResult> {
    const relPath = this.parseSelfUri(uri);
    const abs = await this.resolveExisting(relPath);
    const s = await stat(abs);
    if (!s.isDirectory()) throw new TextError(t('notDirectory'));
    const dispUri = toUri(this.root.name, relPath);
    this.debugSampled(`list:${dispUri}`, `storage.list ${dispUri}`);

    // abs 已是真实路径、在根内，它下面不是链接的项必然在根内：直接拼、取它自己的属性。只有链接按 resolveExisting 取真实路径、
    // 判在不在根内。一批 LIST_STATS 项同时取，按目录里的次序收
    const entries = await readdir(abs, { withFileTypes: true });
    const result: StorageEntry[] = [];
    for (let start = 0; start < entries.length; start += LIST_STATS) {
      const batch = await Promise.all(
        entries.slice(start, start + LIST_STATS).map(async (entry): Promise<StorageEntry | undefined> => {
          const { name } = entry;
          const childRel = normalizeRelPath(`${relPath}/${name}`);
          try {
            const childStat = entry.isSymbolicLink()
              ? await stat(await this.resolveExisting(childRel))
              : await lstat(join(abs, name));
            return { ...localEntry(name, childRel, childStat), uri: toUri(this.root.name, childRel) };
          } catch {
            // 跳过指向根目录外或无法读取的符号链接/条目。
            return undefined;
          }
        }),
      );
      for (const row of batch) if (row) result.push(row);
    }

    result.sort(dirsFirstByName);

    return {
      path: relPath,
      entries: result,
    };
  }

  async stat(uri: string): Promise<StorageStat> {
    const relPath = this.parseSelfUri(uri);
    const abs = await this.resolveExisting(relPath);
    const dispUri = toUri(this.root.name, relPath);
    this.debugSampled(`stat:${dispUri}`, `storage.stat ${dispUri}`);
    return this.statFromAbs(abs, relPath);
  }

  async readFile(uri: string, encoding?: BufferEncoding): Promise<string | Buffer> {
    const relPath = this.parseSelfUri(uri);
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
    const abs = await this.resolveExisting(relPath);
    await this.guard.check(abs, 'read');
    const fileStat = await this.statFromAbs(abs, relPath);
    if (fileStat.isDirectory) throw new TextError(t('downloadDirectory'));
    this.logger.info(`storage.download ${toUri(this.root.name, relPath)} size=${fileStat.size}`);
    return { stream: webStream(await open(abs)), stat: fileStat };
  }

  async writeFile(uri: string, data: string | Uint8Array, options?: StorageWriteOptions): Promise<void> {
    const relPath = this.parseSelfUri(uri);
    this.requireWritable();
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

  /**
   * 递归创建目录（自动建缺失父目录；已存在则幂等）。resolveForWrite 约束在根内
   * （宿主绝对路径 / `..` 逃逸 / symlink 都被挡），与其它写操作同防护。
   */
  async mkdir(uri: string): Promise<string> {
    const relPath = this.parseSelfUri(uri);
    this.requireWritable();
    if (!relPath) throw new TextError(t('rootExists'));
    const abs = await this.resolveForWrite(relPath);
    await this.guard.check(abs, 'write');
    await mkdir(abs, { recursive: true }); // recursive：建全路径；已存在则 no-op（幂等）
    this.logger.info(`storage.mkdir ${toUri(this.root.name, relPath)}`);
    return toUri(this.root.name, relPath);
  }

  async delete(uri: string): Promise<void> {
    const relPath = this.parseSelfUri(uri);
    this.requireWritable();
    // 字面空路径与 `sub/..` 这类解析回根本身的路径都是删根（normalizeRelPath 不中和 `..`）
    if (resolve(this.root.realPath, relPath) === this.root.realPath) throw new TextError(t('deleteRoot'));
    const abs = await this.resolveEntry(relPath);
    await this.guard.check(abs, 'write', true);
    await remove(abs);
    this.logger.info(`storage.delete ${toUri(this.root.name, relPath)}`);
  }

  async resolveLocalPath(uri: string, access: 'read' | 'write' = 'read'): Promise<string> {
    const relPath = this.parseSelfUri(uri);
    const write = access === 'write';
    if (write) this.requireWritable();
    const abs = write ? await this.resolveForWrite(relPath) : await this.resolveExisting(relPath);
    // 以写的方式交出目录时连子树一起查。以读的方式交出目录（命令的工作目录等）不查子树：拿到目录的工具
    // 本来就能按绝对路径读任何文件，挡它们靠沙箱对读写都要批的路径的拒读，在这里拒只会让数据目录的上级目录用不了
    await this.guard.check(abs, access, write);
    this.logger.debug(`storage.resolveLocalPath ${toUri(this.root.name, relPath)} access=${access}`);
    return abs;
  }

  /**
   * 监听某个 URI 下的变化（见 watchPath）：目录看整个子树，文件只报它自己的事件。事件路径相对存储根，去抖：同一路径 50ms 内只
   * 触发一次。
   */
  watch(uri: string, listener: StorageWatchListener): StorageUnwatch {
    const baseRelToRoot = this.parseSelfUri(uri);
    const absBase = resolve(this.root.realPath, baseRelToRoot);
    if (!isInside(this.root.realPath, absBase)) {
      throw new TextError(t('badPath'));
    }

    const debounceMs = 50;
    const pending = new Map<string, NodeJS.Timeout>();
    let closed = false;

    const emit = (eventRelToRoot: string): void => {
      if (closed) return;
      const existing = pending.get(eventRelToRoot);
      if (existing) clearTimeout(existing);
      const timer = setTimeout(() => {
        pending.delete(eventRelToRoot);
        const event: StorageWatchEvent = {
          uri: toUri(this.root.name, eventRelToRoot),
          path: eventRelToRoot,
        };
        try {
          listener(event);
        } catch (err) {
          this.logger.warn(`storage.watch listener 抛错 ${event.uri}: ${err}`);
        }
      }, debounceMs);
      pending.set(eventRelToRoot, timer);
    };

    const stop = watchPath(
      this.root.realPath,
      absBase,
      path => emit(relative(this.root.realPath, path).split(sep).join('/')),
      e => this.logger.warn(`storage.watch 错误 ${toUri(this.root.name, baseRelToRoot)}: ${e}`),
    );
    this.logger.debug(`storage.watch ${toUri(this.root.name, baseRelToRoot)}`);

    // 调用方先退订时撤销登记；已关闭的提供者上登记会就地执行，此时 offDispose 尚未赋值
    let offDispose: (() => void) | undefined;
    const unwatch = (): void => {
      if (closed) return;
      closed = true;
      offDispose?.();
      for (const timer of pending.values()) clearTimeout(timer);
      pending.clear();
      stop();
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

  private requireWritable(): void {
    if (!this.root.writable) throw new TextError(t('readOnly', { name: this.root.name }));
  }

  private async resolveExisting(relPath: string): Promise<string> {
    const lexical = resolve(this.root.realPath, relPath);
    if (!isInside(this.root.realPath, lexical)) throw new TextError(t('badPath'));
    const resolved = await realpath(lexical);
    if (!isInside(this.root.realPath, resolved)) throw new TextError(t('badPath'));
    return resolved;
  }

  /**
   * 删除的目标：上级取真实路径、核在根内，接上最后一段，最后一段不跟随（是链接时删的是链接本身）；不存在时抛 ENOENT
   */
  private async resolveEntry(relPath: string): Promise<string> {
    const lexical = resolve(this.root.realPath, relPath);
    if (!isInside(this.root.realPath, lexical)) throw new TextError(t('badPath'));
    const parent = await realpath(dirname(lexical));
    if (!isInside(this.root.realPath, parent)) throw new TextError(t('badPath'));
    const abs = join(parent, basename(lexical));
    await lstat(abs);
    return abs;
  }

  private async resolveForWrite(relPath: string): Promise<string> {
    const lexical = resolve(this.root.realPath, relPath);
    if (!isInside(this.root.realPath, lexical)) throw new TextError(t('badPath'));
    const existingParent = await this.findExistingParent(dirname(lexical));
    const parent = await realpath(existingParent);
    if (!isInside(this.root.realPath, parent)) throw new TextError(t('badPath'));
    if ((await lstatOf(lexical))?.isSymbolicLink()) throw new TextError(t('symlink'));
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
    const path = relPath || relative(this.root.realPath, abs);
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
}

/**
 * 原子写：先写同目录下的临时文件再改名换上（同分区原子覆盖），崩溃与并发都不会留下半份（Windows 上正开着的除外）。权限位见调用处；
 * 写好了、换上之前调 ready，signal 中止时不再写、不换上
 */
async function atomicWrite(
  abs: string,
  data: string | Uint8Array | Readable,
  mode: number | undefined,
  { signal, ready }: { signal?: AbortSignal; ready?: (file: FileHandle) => Promise<void> } = {},
): Promise<void> {
  // 随机名避免并发写同一路径撞出同名 tmp（一方 rename 后另一方 ENOENT，或串写对方内容）；不带原名，原名再长也放得下
  const tmp = join(dirname(abs), stagedName());
  try {
    // 权限位与时间按打开的文件设：按路径设的话，这期间把临时文件换成链接，改到的是链接指向的
    const file = await open(tmp, 'wx', mode);
    try {
      await writeFile(file, data, { signal });
      if (mode !== undefined) await file.chmod(mode).catch(() => {});
      await ready?.(file);
    } finally {
      await file.close();
    }
    await rename(tmp, abs).catch(async err => {
      // Windows 的沙箱在命令跑着时开着受保护的文件，装着它的目录才挪不走：换不掉它，写得进它。只读的、是目录的这样也写不进
      if (process.platform !== 'win32' || (err as NodeJS.ErrnoException).code !== 'EPERM') throw err;
      // 内容是流的要的是另一份，写进原来的不算
      if (data instanceof Readable) throw err;
      // 先删：腾出它占的空间，原地写用得上
      await rm(tmp).catch(() => {});
      // 还没有的写不进去，报换不上的原因
      await overwrite(abs, data).catch(later => {
        throw (later as NodeJS.ErrnoException).code === 'ENOENT' ? err : later;
      });
    });
  } catch (err) {
    await rm(tmp, { force: true }).catch(() => {});
    throw err;
  }
}

/** 原地改写已有的文件。先定好长度：盘满时在这里就报错，原来的内容不动；写到一半出错的带 partial */
async function overwrite(abs: string, data: string | Uint8Array): Promise<void> {
  const file = await open(abs, 'r+');
  try {
    await file.truncate(Buffer.byteLength(data));
    await file.writeFile(data).catch(err => {
      throw Object.assign(err, { partial: true });
    });
  } finally {
    await file.close();
  }
}

/** 不存在（ENOENT）的没有，别的错照抛 */
const orMissing = <T>(found: Promise<T>): Promise<T | undefined> =>
  found.catch(err => {
    if ((err as NodeJS.ErrnoException).code === 'ENOENT') return undefined;
    throw err;
  });

/** 路径本身（不跟随最后一段的链接）的信息 */
const lstatOf = (path: string): Promise<Stats | undefined> => orMissing(lstat(path));

/** 判过的路径这一项本身的信息，它或它的上级不在的没有；判过之后上级换成了链接的报错 */
const itemAt = (path: string): Promise<Stats | undefined> => orMissing(atEntry(path, at => lstat(at)));

/** 判过的真实路径的信息；判过之后它或它的上级换成了链接的报错 */
async function statOf(real: string): Promise<Stats> {
  const s = await atEntry(real, at => lstat(at));
  if (s.isSymbolicLink()) throw swapped(real);
  return s;
}
const swapped = (real: string) =>
  Object.assign(new Error(`ELOOP: too many symbolic links encountered, stat '${real}'`), { code: 'ELOOP' });

/** 删判过的这一项，是目录的连同其下一起删。删到一半失败的，已经删掉的回不来：报错里写明，照旧带着 partial */
async function remove(path: string): Promise<void> {
  await removeTree(path).catch(err => {
    if (!err.partial) throw err;
    throw Object.assign(new TextError(t('deletedPartly', { path, reason: textOf(err) }), { cause: err }), {
      code: err.code,
      partial: true,
    });
  });
}

/** 比真实路径用的写法：不分大小写的平台上折叠 */
const pathKey = (path: string) => (foldsCase(process.platform) ? foldPath(path) : path);

/** 经视图正在做、排着的改动：各自动的路径（{@link pathKey}），与做完的时刻 */
const changes = new Set<{ readonly keys: readonly string[]; readonly done: Promise<unknown> }>();

/**
 * 排队做一次改动，change 收 paths 各自的落点：先到的动着同一路径或上下级路径时，等它们做完。检查点记下的先后因此就是磁盘上的先后，
 * 目录也不会在往里面写到一半时被移走、删掉；路径互不相干的照样并行。只等先到的，不会互相等
 */
async function inOrder<T>(paths: readonly string[], change: (...places: string[]) => Promise<T>): Promise<T> {
  const places = await Promise.all(paths.map(landing));
  const keys = places.map(pathKey);
  const earlier = [...changes].filter(({ keys: others }) =>
    others.some(a => keys.some(b => isInside(a, b) || isInside(b, a))),
  );
  const result = Promise.all(earlier.map(({ done }) => done)).then(() => change(...places));
  const entry = { keys, done: result.catch(() => {}) };
  changes.add(entry);
  try {
    return await result;
  } finally {
    changes.delete(entry);
  }
}

/** 正在建的目录建好的时刻，见 {@link LocalView.makeDir} */
let making: Promise<unknown> = Promise.resolve();

/** 本机文件视图只读普通文件：目录报不能读取目录，命名管道、设备等报不是普通文件 */
function regularFile(s: Stats): void {
  if (s.isDirectory()) throw new TextError(t('readDirectory'));
  if (!s.isFile()) throw new TextError(t('notRegularFile'));
}

/**
 * 按判过的真实路径打开要读的文件。命名管道打开时要等写入方、设备读不到头，打开之前按类型拒掉；以不阻塞的方式打开、再按打开的
 * 描述符核一次类型：判过之后换进来的命名管道打开不挂住，照样拒
 */
async function openRegular(real: string): Promise<FileHandle> {
  regularFile(await statOf(real));
  const file = await openToRead(real);
  try {
    regularFile(await file.stat());
    return file;
  } catch (err) {
    await file.close();
    throw err;
  }
}

/** 读流一块多少字节：大文件边读边算摘要，64 KiB 比这样慢一成多；再大一倍只再快一成，下载时多占的内存却翻倍 */
const STREAM_BLOCK_BYTES = 128 * 1024;

/**
 * 契约收的读流，file 归它管：有人读才读下一块，读完、读出错与取消时都关掉文件。不用 `Readable.toWeb`：读了一块随即取消时，它之后往
 * 关了的流里放数据，抛出的错没有人接，进程退出
 */
function webStream(file: FileHandle): ReadableStream<Uint8Array> {
  return new ReadableStream<Uint8Array>(
    {
      async pull(controller) {
        const { bytesRead, buffer } = await file.read(new Uint8Array(STREAM_BLOCK_BYTES)).catch(async err => {
          await file.close();
          throw err;
        });
        if (bytesRead > 0) return controller.enqueue(buffer.subarray(0, bytesRead));
        await file.close();
        controller.close();
      },
      cancel: () => file.close(),
    },
    { highWaterMark: 0 },
  );
}

/** 判过的真实路径的属性，s 是它的信息 */
const localStat = (real: string, s: Stats): LocalStat => ({
  ...localEntry(basename(real), real, s),
  birthtime: s.birthtime.toISOString(),
  mode: s.mode & 0o777,
});

/**
 * 判过的、已有的路径换成磁盘上的写法：不分大小写的卷上，调用方给的可能只差大小写。s 是它本身的信息：是链接的取真实路径会跟过去，
 * 按目录里列着的名字找
 */
async function onDisk(path: string, s: Stats): Promise<string> {
  if (!s.isSymbolicLink()) {
    const real = await realpath(path).catch(() => path);
    return pathKey(real) === pathKey(path) ? real : path;
  }
  const dir = dirname(path);
  const names = await inDir(dir, inside => readdir(inside));
  if (names.includes(basename(path))) return path;
  // 折叠后相同的可能不止一个（折叠比磁盘多认几对），编号相同的才是它
  for (const name of names.filter(each => pathKey(each) === pathKey(basename(path))))
    if ((await lstatOf(join(dir, name)))?.ino === s.ino) return join(dir, name);
  return path;
}

/** 目录 dir 在磁盘上的写法。它不在、不是目录、它或它的上级是链接的，都算不存在 */
async function realDir(dir: string): Promise<string> {
  const real = await realpath(dir);
  // 写法对不上的：不分大小写的卷上给了另一种写法，或经链接到了别处
  if (real !== dir)
    for (let at = dir; dirname(at) !== at; at = dirname(at)) if ((await lstat(at)).isSymbolicLink()) throw absent(dir);
  return real;
}
const absent = (path: string) => Object.assign(new Error(`ENOENT: ${path}`), { code: 'ENOENT' });

/**
 * path 那里的一项：上级的真实写法接上它的名字，它的信息与编号。上级里有链接的（断掉的、指到别处的）算不存在。judged：path 是判过的，
 * 就取它，不再取一次真实写法：这期间上级换成过链接的话，取到的是没判过的别处
 */
async function identityOf(path: string, judged?: true): Promise<{ at: string; s: Stats; id: string }> {
  try {
    const at = judged ? path : join(await realDir(dirname(path)), entryName(path));
    const [s, exact] = await atEntry(at, entry => Promise.all([lstat(entry), lstat(entry, { bigint: true })]));
    return { at, s, id: idOf(exact) };
  } catch (err) {
    const { code } = err as { code?: string };
    throw code === 'ELOOP' || code === 'ENOTDIR' ? absent(path) : err;
  }
}

/**
 * 把判过的 top 那里的普通文件（是目录的连同其下）各另写一份换上，内容、权限位与修改时间照旧，换好的记进 renewed：原来那一份的别的名字
 * （硬链接）与开着的描述符改不到换上的。有一个换不成、signal 中止的，等同时在写的都停下才抛出
 */
async function renewFiles(top: string, renewed: RenewedFile[], signal: AbortSignal | undefined): Promise<void> {
  const files: string[] = [];
  const dirs: string[] = [];
  const sort = (path: string, item: Pick<Stats, 'isDirectory' | 'isFile'>) => {
    if (item.isDirectory()) dirs.push(path);
    else if (item.isFile()) files.push(path);
  };
  sort(top, await atEntry(top, at => lstat(at)));
  // 边走边往后接
  for (const dir of dirs)
    for (const item of await inDir(dir, at => readdir(at, { withFileTypes: true }))) sort(join(dir, item.name), item);
  for (let start = 0; start < files.length; start += RENEW_FILES) {
    const batch = files.slice(start, start + RENEW_FILES).map(async path => {
      renewed.push(await renewFile(path, signal));
    });
    for (const each of await Promise.allSettled(batch)) {
      if (each.status === 'fulfilled') continue;
      signal?.throwIfAborted();
      throw each.reason;
    }
  }
}

/** 另写 path 这个文件一份换上 */
async function renewFile(path: string, signal: AbortSignal | undefined): Promise<RenewedFile> {
  const { s, id } = await identityOf(path, true);
  let now!: LocalItem;
  const file = await openRegular(path);
  try {
    // 只读到此刻的大小：开着的描述符可能一直在往里加
    const content = file.createReadStream({ autoClose: false, end: Math.max(0, s.size - 1) });
    await atEntry(path, at =>
      atomicWrite(at, content, s.mode & 0o777, {
        signal,
        // 换上之后只剩交回：那时再做的有一步没成，换过了却没有报
        async ready(renewed) {
          await renewed.utimes(s.atime, s.mtime);
          const [made, exact] = await Promise.all([renewed.stat(), renewed.stat({ bigint: true })]);
          now = { ...localStat(path, made), id: idOf(exact), nlink: made.nlink };
        },
      }),
    );
  } finally {
    await file.close();
  }
  return { was: { id, birthtime: s.birthtime.toISOString() }, now };
}

/** 没做成的一次改动动过没有：删到一半、写到一半的错带着 partial */
const unfinished = (err: unknown): MutationOutcome => ((err as { partial?: boolean }).partial ? 'partial' : 'undone');

const taken = () => new TextError(t('targetExists'));

/**
 * 以独占方式占住判过的目标：directory 为真建空目录，否则建空文件；目标已在（含查过之后才出现的）时报目标已存在。交回的函数看按目标打开的
 * at 那里还是不是这个占位：装着它的目录整个换成了别的、占位里写进了东西的不是，占位没了的算是
 */
async function occupy(target: string, directory: boolean): Promise<(at: string) => Promise<boolean>> {
  const own = await atEntry(target, async at => {
    if (directory) {
      await mkdir(at);
      return idOf(await lstat(at, { bigint: true }));
    }
    const file = await open(at, 'wx');
    try {
      return idOf(await file.stat({ bigint: true }));
    } finally {
      await file.close();
    }
  }).catch(err => {
    throw (err as NodeJS.ErrnoException).code === 'EEXIST' ? taken() : err;
  });
  return async at => {
    const now = await orMissing(lstat(at, { bigint: true }));
    return !now || (idOf(now) === own && (directory || now.size === 0n));
  };
}

/** 列目录的次序：先目录后文件，各按名字排 */
const dirsFirstByName = (a: LocalEntry, b: LocalEntry) =>
  a.isDirectory !== b.isDirectory ? (a.isDirectory ? -1 : 1) : a.name.localeCompare(b.name);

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
 * 按一张触及凭据开的本机文件视图（契约见 api-storage 的 LocalFiles）。路径先取真实路径再交凭据判，读写的就是凭据交回的、判的那个路径：
 * 判过之后的读写都经 util-node-nofollow，这期间路径上哪一级被换成链接也不碰它指到的地方，报错，或照旧动判过的那个目录。写的落点按上级的
 * 真实路径取，最后一段是链接时写入拒、移动与删除动的是链接本身
 */
class LocalView implements LocalFiles {
  constructor(
    private readonly credential: ReachCredential,
    private readonly logger: Logger,
    private readonly record: MutationRecorder,
  ) {}

  async list(path: string): Promise<LocalEntry[]> {
    const dir = await this.readable(path);
    if (!(await statOf(dir)).isDirectory()) throw new TextError(t('notDirectory'));
    // dir 是判过的真实路径，它下面不是链接的项直接拼就是真实路径，只有链接取真实路径。断掉的链接、读不了的、指到没回话的盘上的
    // 跳过；跟随链接后读不得的（读写都要批的、指到范围外的）不列。一批 LIST_STATS 项同时判、取属性，按目录里的次序收
    const entries: LocalEntry[] = [];
    await inDir(dir, async at => {
      const items = await readdir(at, { withFileTypes: true });
      for (let start = 0; start < items.length; start += LIST_STATS) {
        const batch = await Promise.all(
          items.slice(start, start + LIST_STATS).map(async item => {
            const child = join(dir, item.name);
            const followed = () => diskAnswers(child).then(() => realpath(child));
            const real = item.isSymbolicLink() ? await followed().catch(() => undefined) : child;
            const judged = real === undefined ? undefined : (await this.credential.permitted('read', real))?.path;
            if (judged === undefined) return undefined;
            const s = await (judged === child ? lstat(join(at, item.name)) : statOf(judged)).catch(() => undefined);
            return s && !s.isSymbolicLink() ? localEntry(item.name, child, s) : undefined;
          }),
        );
        for (const entry of batch) if (entry) entries.push(entry);
      }
    });
    return entries.sort(dirsFirstByName);
  }

  async stat(path: string): Promise<LocalStat> {
    const real = await this.readable(path);
    return localStat(real, await statOf(real));
  }

  async lstat(path: string): Promise<LocalItem> {
    return this.itemOf(path);
  }

  async readFile(path: string, encoding?: BufferEncoding): Promise<string | Buffer> {
    const file = await openRegular(await this.readable(path));
    try {
      return encoding ? await file.readFile(encoding) : await file.readFile();
    } finally {
      await file.close();
    }
  }

  async createReadStream(path: string) {
    return webStream(await openRegular(await this.readable(path)));
  }

  async writeFile(
    path: string,
    data: Parameters<LocalFiles['writeFile']>[1],
    options: { readonly exclusive?: true; readonly mode?: number } = {},
  ): Promise<string> {
    return this.change([path], async (permit, at) => {
      let { exclusive } = options;
      const existing = await lstatOf(at);
      if (existing?.isSymbolicLink()) throw new TextError(t('symlink'));
      if (existing?.isDirectory()) throw new TextError(t('overwriteDirectory'));
      const permitted = await permit(at);
      if (existing && exclusive) throw taken();
      const place = existing ? await onDisk(permitted, existing) : permitted;
      const createReadStream = async () => {
        if ((await this.permitRead(place)) !== place) throw swapped(place);
        return webStream(await openRegular(place));
      };
      const original = (limit: number) =>
        readLocalFileWithin({ createReadStream }, place, limit).catch(err => {
          // 没有原文的，与此刻读不到的（装着它的目录刚好被挪开）：写的时候那里已经有文件的，不能盖掉
          exclusive = true;
          throw err;
        });
      const content = typeof data === 'function' ? await data(original, place) : data;
      // 先建目录再快照文件：清单里目录排在文件之前，回滚逆序先删文件、再删空了的目录
      const target = join(await this.makeDir(dirname(place)), basename(place));
      let held: Awaited<ReturnType<typeof occupy>> | undefined;
      await this.recorded(
        'write',
        target,
        async () => {
          // 排他写同移动先以独占方式占住目标：查过之后才出现的占不住，报目标已存在、不盖掉；改名原子地换掉占位
          if (exclusive) held = await occupy(target, false);
          await atEntry(target, async at => {
            // 在写的地方看原来的：判之前看到的，可以是上级换成链接的那一刻别处的
            const old = await lstatOf(at);
            if (existing && !old) throw absent(target);
            // 没给权限位的，覆盖已有文件时沿用它的，否则可执行脚本写一次就从 755 掉到 644
            const mode = options.mode ?? (old && !old.isSymbolicLink() ? old.mode & 0o777 : undefined);
            await atomicWrite(at, content, mode, {
              ready: async () => {
                if (held && !(await held(at))) throw taken();
              },
            });
          });
        },
        {
          failed: async err => {
            // 那里已经不是占位的不动它。占位删不掉的，新建了一个空文件；装着它的目录不在了、换成了别的，那里没有这次建的
            const left =
              held &&
              (await atEntry(target, async at => {
                if (await held?.(at)) await rm(at, { force: true });
              }).then(
                () => false,
                ({ code }: NodeJS.ErrnoException) => !['ENOENT', 'ELOOP', 'ENOTDIR'].includes(code ?? ''),
              ));
            return left ? 'done' : unfinished(err);
          },
        },
      );
      this.logger.info(`storage.local.write ${target} size=${Buffer.byteLength(content)}`);
      return target;
    });
  }

  async move(
    from: string,
    to: string,
    { signal }: { readonly signal?: AbortSignal } = {},
  ): Promise<{ from: string; to: string }> {
    return this.change([from, to], async (permit, at, dest) => {
      const moving = await lstat(at);
      const permitted = await permit(at, true);
      const place = await permit(dest, true);
      const source = await onDisk(permitted, moving);
      const target = join(await this.makeDir(dirname(place)), entryName(place));
      const existing = await lstatOf(target);
      // 大小写不敏感的卷上只改大小写：目标就是源本身（身份相同、同一个上级、名字折叠后相同），照常改名，不占位。目标的写法是目录里
      // 另有的一项时不算（大小写敏感的卷上名字只差大小写的两个硬链接）；同一个文件的别的名字（硬链接）也不算：改名对同一个文件的
      // 两个名字什么都不做却报成功
      const recase =
        existing !== undefined &&
        existing.dev === moving.dev &&
        existing.ino === moving.ino &&
        dirname(source) === dirname(target) &&
        foldPath(basename(source)) === foldPath(basename(target)) &&
        !(await inDir(dirname(target), dir => readdir(dir))).includes(basename(target));
      // 先以独占方式占住目标（源是目录建空目录，否则建空文件）再交快照：快照读源文件期间别人在目标位置建出的东西不会被改名盖掉。
      // 目标已在（早就在的与查过之后才出现的）就占不住，报目标已存在，这时还没有记下这次移动
      const held = recase ? undefined : await occupy(target, moving.isDirectory());
      let moved = false;
      const renewed: RenewedFile[] = [];
      try {
        await this.recorded(
          'rename',
          source,
          async () => {
            await atEntry(source, from =>
              atEntry(target, async to => {
                if (held && !(await held(to))) throw taken();
                // Windows 上改名换不掉已有的目录：先删目录占位，从这里到改名之间别人在目标位置建出的东西让改名失败
                if (held && moving.isDirectory() && process.platform === 'win32') await rmdir(to);
                // 空目录与文件的占位由改名原子地换掉
                await rename(from, to);
              }),
            );
            moved = true;
            // 命令不经批准写不了那里：它先前给里面的文件留的别的名字、开着的描述符也不能改到
            const { allowed } = await this.credential.require([{ effect: 'write', path: target, whole: true }]);
            if (!allowed) await renewFiles(target, renewed, signal);
          },
          {
            toPath: target,
            renewed,
            // 已经移过去的放回原处，放不回的留在那里
            failed: async () => {
              if (!moved) return 'undone';
              try {
                await atEntry(target, from => atEntry(source, to => rename(from, to)));
              } catch {
                return 'done';
              }
              // 换过了的随着放回去
              for (const { now } of renewed) now.path = source + now.path.slice(target.length);
              return 'undone';
            },
          },
        );
      } catch (err) {
        // 删掉自己的占位；那里已经不是它的、删不掉的（目录里被放进了东西）留着，报原来的错
        if (held && !moved)
          await atEntry(target, async at => {
            if (await held(at)) await (moving.isDirectory() ? rmdir : unlink)(at);
          }).catch(() => {});
        throw err;
      }
      this.logger.info(`storage.local.move ${source} -> ${target}`);
      return { from: source, to: target };
    });
  }

  async mkdir(path: string, options?: { readonly mode?: number }): Promise<string> {
    return this.change([path], async (permit, at) => {
      const permitted = await permit(at);
      // 点名的就是链接的，判的是它指到的地方：指到目录的算已经在了；断掉的照系统的报已存在，不在它指到的地方建
      if ((await lstatOf(at))?.isSymbolicLink() && !(await lstatOf(permitted)))
        throw Object.assign(new Error(`EEXIST: file already exists, mkdir '${at}'`), { code: 'EEXIST' });
      const target = await this.makeDir(permitted, options?.mode);
      this.logger.info(`storage.local.mkdir ${target}`);
      return target;
    });
  }

  async delete(path: string): Promise<string> {
    return this.change([path], async (permit, at) => {
      const s = await lstat(at);
      const target = await onDisk(await permit(at, true), s);
      await this.recorded('delete', target, () => remove(target), {
        // 目录可能已经删掉一部分
        failed: unfinished,
      });
      this.logger.info(`storage.local.delete ${target}`);
      return target;
    });
  }

  async rmdir(path: string): Promise<void> {
    await this.change([path], async (permit, at) => {
      const s = await lstat(at);
      const target = await onDisk(await permit(at, true), s);
      if (!s.isDirectory()) throw Object.assign(new TextError(t('notDirectory')), { code: 'ENOTDIR' });
      if ((await inDir(target, dir => readdir(dir))).length > 0)
        throw Object.assign(new TextError(t('notEmpty')), { code: 'ENOTEMPTY' });
      await this.recorded('rmdir', target, () => atEntry(target, entry => rmdir(entry)));
      this.logger.info(`storage.local.rmdir ${target}`);
    });
  }

  /** 读的路径：跟随链接取真实路径，凭据此刻许读，changing 见 {@link permitRead} */
  private async readable(path: string, changing?: readonly string[]): Promise<string> {
    await diskAnswers(absolute(path));
    return this.permitRead(await realpath(path), changing);
  }

  /** 路径本身的信息：判许不许读也按它自己的路径 */
  private async itemOf(path: string, changing?: readonly string[]): Promise<LocalItem> {
    await diskAnswers(dirname(absolute(path)));
    const found = await identityOf(path);
    const at = await onDisk(found.at, found.s);
    const real = await this.permitRead(at, changing, true);
    // 判的那一刻上级是链接的，判的是另一处：按那一处另取
    const { s, id } = real === at ? found : await identityOf(real, true);
    const link = s.isSymbolicLink() ? { link: await atEntry(real, entry => readlink(entry)) } : undefined;
    return { ...localStat(real, s), id, nlink: s.nlink, ...link };
  }

  /**
   * 凭据此刻许读这个真实路径（itself：是链接时判链接本身）；是 changing（这次要改的路径）之一或在它下面的不判。交回判的那个路径，
   * 读按它读
   */
  private async permitRead(real: string, changing: readonly string[] = [], itself?: true): Promise<string> {
    if (changing.some(target => isInside(pathKey(target), pathKey(real)))) return real;
    const judged = await this.credential.permitted('read', real, itself);
    if (!judged) throw new TextError(t('localReadRefused', { path: real }));
    return judged.path;
  }

  /**
   * 按先后改 paths 这几处（{@link inOrder}）。permit 判凭据此刻许写这个落点，whole 为整个换掉它（移动的两端、删除），交回判的那个路径，
   * 改按它改；落定之后告诉凭据写完了，两处的是从前一处移到后一处，移成了的先说移到的
   */
  private change<T>(
    paths: readonly string[],
    act: (permit: (target: string, whole?: true) => Promise<string>, ...places: string[]) => Promise<T>,
  ): Promise<T> {
    const permitted: NonNullable<Awaited<ReturnType<ReachCredential['permitted']>>>[] = [];
    const permit = async (target: string, whole?: true) => {
      const judged = await this.credential.permitted('write', target, whole);
      if (!judged) throw new TextError(t('localWriteRefused', { path: target }));
      permitted.push(judged);
      return judged.path;
    };
    const tell = (done: boolean) => {
      const [from] = permitted;
      for (const each of permitted.reverse()) each.wrote(done && each !== from ? from.path : undefined);
    };
    return inOrder(paths, (...places) => act(permit, ...places)).then(
      result => {
        tell(true);
        return result;
      },
      err => {
        tell(false);
        throw err;
      },
    );
  }

  /**
   * 建目录连同还不在的上级，交回它在磁盘上的写法。mode 是新建的最后一级的权限位。同时做的改动可能要建同一级：建目录一件一件来，后到的
   * 看得到先到的建好了
   */
  private async makeDir(dir: string, mode?: number): Promise<string> {
    const existing = await itemAt(dir);
    if (existing?.isDirectory()) return onDisk(dir, existing);
    const made = making.then(() => this.makeLevels(dir, mode));
    making = made.catch(() => {});
    return made;
  }

  /** 要新建的每一级从上往下各交一次检查点，回滚时空了才删 */
  private async makeLevels(dir: string, mode?: number): Promise<string> {
    // 根目录都不在的（Windows 上没有这个盘符）照系统的报错
    const existing = await (dirname(dir) === dir ? lstat : itemAt)(dir);
    if (existing) {
      // 那里是别的，照系统的报错。判过之后换进来的链接也是，不跟过去
      if (!existing.isDirectory()) await atEntry(dir, at => mkdir(at));
      return onDisk(dir, existing);
    }
    const path = join(await this.makeLevels(dirname(dir)), basename(dir));
    let made = false;
    await this.recorded(
      'mkdir',
      path,
      async () => {
        await atEntry(path, async at => {
          await mkdir(at).catch(async err => {
            // 刚看过之后别人建出来的照用
            if ((err as NodeJS.ErrnoException).code !== 'EEXIST' || !(await lstat(at)).isDirectory()) throw err;
          });
        });
        made = true;
        // 建的时候给的权限位还要过一道 umask
        if (mode !== undefined) await inDir(path, at => chmod(at, mode));
      },
      { failed: () => (made ? 'done' : 'undone') },
    );
    return path;
  }

  /**
   * 对 path 做一次改动（step），做之前交给记录方、做完报给它，原内容与之后的样子它经 {@link readerFor} 读。step 没做成时怎样了由 failed 说，
   * 不给的是什么都没动；renewed 是 step 里另写了一份换上的文件
   */
  private async recorded(
    op: 'write' | 'delete' | 'rename' | 'mkdir' | 'rmdir',
    path: string,
    step: () => Promise<unknown>,
    {
      toPath,
      renewed,
      failed = () => 'undone',
    }: {
      toPath?: string;
      renewed?: readonly RenewedFile[];
      failed?: (err: unknown) => MutationOutcome | Promise<MutationOutcome>;
    } = {},
  ): Promise<void> {
    const reader = this.readerFor(toPath === undefined ? [path] : [path, toPath]);
    const report = await this.record(path, op, reader, toPath);
    let outcome: MutationOutcome = 'done';
    try {
      await step();
    } catch (err) {
      outcome = await failed(err);
      throw err;
    } finally {
      await report?.(outcome, renewed);
    }
  }

  /**
   * 交给记录方的只读者：读法同这个视图的 lstat 与 createReadStream，真实路径是 paths（这次要改的路径）之一或在它下面的不按凭据的读
   * 许可：批了写、没批读的路径也备份得上，随目录移走的文件回合结束时也读得到。经链接指到别处的与别的路径照凭据判，借它读不到凭据读不得的
   */
  private readerFor(paths: readonly string[]): MutationReader {
    return {
      lstat: path => this.itemOf(path, paths),
      createReadStream: async path => webStream(await openRegular(await this.readable(path, paths))),
    };
  }
}

/** 只收绝对路径 */
function absolute(path: string): string {
  if (!isAbsolute(path)) throw new TextError(t('notAbsolute', { path }));
  return path;
}

/**
 * 写的落点：上级目录的真实路径（还不存在的从最近的已存在的上级取）接上最后一段，最后一段不跟随。上级里有断掉的链接的报错：往下建会建到它
 * 指到的地方去
 */
async function landing(path: string): Promise<string> {
  const abs = absolute(path);
  await diskAnswers(dirname(abs));
  const { real, stat } = await identify(dirname(abs));
  for (let at = real; !stat && dirname(at) !== at; at = dirname(at)) {
    const found = await lstatOf(at);
    if (found?.isSymbolicLink()) {
      // 链接成环、指到进不去的地方的照系统的报
      await orMissing(realpath(at));
      throw Object.assign(new TextError(t('brokenLink', { path: at })), { code: 'ENOENT' });
    }
    if (found) break;
  }
  return join(real, entryName(abs));
}

/**
 * 本插件登记的唯一一个 storage 提供者：按 URI 的根名分给各根的 {@link ScopedStorageService}。根表在登记之前就建好，
 * 依赖方激活时所有根都在。根名不认识时同步抛错并列出已有的根
 */
class LocalStorage implements StorageService {
  constructor(
    private readonly roots: ReadonlyMap<string, ScopedStorageService>,
    private readonly logger: Logger,
    private readonly services: Services,
  ) {}

  private route(uri: string): ScopedStorageService {
    const { root } = parseUri(uri);
    const scoped = this.roots.get(root);
    if (!scoped) throw new TextError(t('unknownRoot', { root, roots: STORAGE_ROOTS.join(', ') }));
    return scoped;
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
  writeFile(uri: string, data: string | Uint8Array, options?: StorageWriteOptions) {
    return this.route(uri).writeFile(uri, data, options);
  }
  mkdir(uri: string) {
    return this.route(uri).mkdir(uri);
  }
  delete(uri: string) {
    return this.route(uri).delete(uri);
  }
  resolveLocalPath(uri: string, access?: 'read' | 'write') {
    return this.route(uri).resolveLocalPath(uri, access);
  }
  watch(uri: string, listener: StorageWatchListener) {
    return this.route(uri).watch(uri, listener);
  }
  local(credential: ReachCredential, record: MutationRecorder = this.checkpointed): LocalFiles {
    if (!isReachCredential(credential)) throw new TextError(t('noCredential'));
    return new LocalView(credential, this.logger, record);
  }
  /**
   * 交给此刻在场的检查点，不在的不记。动态查而不写进 uses：checkpoint 自己要用存储，声明它会让两者互为依赖；动态查到的不算声明依赖，与
   * 这里需要的语义一致（快照能力有就用、没有就直接落盘，不设激活闸）
   */
  private readonly checkpointed: MutationRecorder = async (...change) =>
    this.services.get(checkpoint)?.beforeMutate(...change);
}

/** 建各根的目录、取真实路径；建不出来的抛错，存储随之不登记 */
async function openRoots(paths: HostPaths, logger: Logger): Promise<Root[]> {
  const dirs = rootPaths(paths);
  const roots: Root[] = [];
  for (const name of STORAGE_ROOTS) {
    await mkdir(dirs[name], { recursive: true });
    const root: Root = { name, realPath: await realpath(dirs[name]), writable: name !== 'logs' };
    logger.info(`root ${name}:/ -> ${root.realPath}${root.writable ? '' : '（只读）'}`);
    roots.push(root);
  }
  return roots;
}

const uses = { provide, services, logger, lifecycle, paths: hostPaths, doctor: optional(doctor) };

export default definePlugin({
  name: PLUGIN_NAME,
  displayName: t('displayName'),
  subsystem: 'storage',
  uses,
  async apply(caps) {
    const logger = caps.logger.use.child('storage');
    const paths = caps.paths.use;
    const guard = new HostFileGuard({ secrets: paths.secrets, config: paths.config });
    const roots = await openRoots(paths, logger);

    // 全部根就绪之后整体登记一个提供者，根在它内部路由：依赖方激活时就看得到每一个根
    const scoped = new Map<string, ScopedStorageService>();
    for (const root of roots) {
      scoped.set(root.name, new ScopedStorageService(root, guard, logger, caps.lifecycle.use.onDispose));
    }
    caps.provide.use(storage, new LocalStorage(scoped, logger, caps.services.use), { label: t('provideLabel') });

    // 诊断检查项：可写的各根真的写得进去，按根各报一项
    caps.doctor.use.registerCheck({
      id: 'storage.roots',
      category: 'filesystem',
      async run() {
        const results: CheckResult[] = [];
        for (const root of roots.filter(r => r.writable)) {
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
