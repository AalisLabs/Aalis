// ----- 存储服务接口 -----

import type { Readable } from 'node:stream';
import type { ReachCredential, ReachRequest, ReachService } from '@aalis/api-reach';

/**
 * 存储根：一张固定的表，提供者都要有。data 是插件状态，pluginData 是各插件的私有目录，tmp、cache 是临时区与缓存，places 是
 * 聊天窗口的文件夹，logs 是宿主写的日志（只读），self 是存下来就生效的内容（人设、技能等），workspace 是默认工作区，
 * attachments 是会话收发与产生的附件
 */
export const STORAGE_ROOTS = [
  'data',
  'pluginData',
  'tmp',
  'cache',
  'places',
  'logs',
  'self',
  'workspace',
  'attachments',
] as const;
export type StorageRoot = (typeof STORAGE_ROOTS)[number];

export interface StorageEntry {
  name: string;
  path: string;
  uri: string;
  isDirectory: boolean;
  size: number;
  mtime: string;
  ext: string;
}

export interface StorageStat {
  name: string;
  path: string;
  uri: string;
  isDirectory: boolean;
  size: number;
  mtime: string;
  birthtime: string;
  ext: string;
}

export interface StorageListResult {
  path: string;
  entries: StorageEntry[];
}

export interface StorageReadStreamResult {
  stream: Readable;
  stat: StorageStat;
}

/** 文件变化事件：创建、修改与删除都报这一种 */
export interface StorageWatchEvent {
  /** 完整 storage URI，如 `self:/demo/notes/a.md` */
  uri: string;
  /** 根内相对路径 */
  path: string;
}

export type StorageWatchListener = (event: StorageWatchEvent) => void;

/** 写文件的选项 */
export interface StorageWriteOptions {
  /**
   * 内容是凭据（登录口令一类）：只给运行 Aalis 的系统用户读写。本地提供者以 0600 建文件，覆写已有文件时一并收紧，
   * 内容从不以更宽的权限落盘；做不到的提供者应拒写，不得照常写成别人读得到的文件
   */
  secret?: boolean;
}

/** 取消监听 */
export type StorageUnwatch = () => void;

/** 本机文件视图里的一项：path 是真实路径 */
export interface LocalEntry {
  name: string;
  path: string;
  isDirectory: boolean;
  size: number;
  mtime: string;
  ext: string;
}

/** 本机文件视图里一个路径的信息 */
export interface LocalStat extends LocalEntry {
  birthtime: string;
  /** 权限位（低 9 位） */
  mode: number;
}

/** 本机文件视图里一个路径本身的信息（{@link LocalFiles.lstat}）：path 是它在磁盘上的写法 */
export interface LocalItem extends LocalStat {
  /**
   * 在磁盘上的编号：与 birthtime 一样，改名、移动（另写一份的除外，见 {@link LocalFiles.move}）、原地改写都不变，另写一份再换上去的是新的
   * 编号；删掉之后别的可能用上同一个
   */
  id: string;
  /** 磁盘上有几个名字指着它（硬链接）；目录的这个数各文件系统算法不同，不表示这个 */
  nlink: number;
  /** 是符号链接时，它里面写的目标，照原样 */
  link?: string;
}

/**
 * 按一张触及凭据开的本机文件视图（文件工具用）。路径一律是绝对路径（相对路径抛错）：读取跟随符号链接取真实路径；写、移动、
 * 删除与建目录取上级目录的真实路径接上最后一段，最后一段是链接时不跟随（移动、删除的是链接本身，写的目标是链接时抛错）。每次
 * 操作按凭据此刻的判定（{@link ReachCredential.permitted}）再核一次，不行的抛错：工具在调用之前已经交过判定，这里兜住判定之后
 * 路径换成链接、指到别处的情形；移动的两端与删除按整个换掉判。交回与结果里的路径都是真实路径。
 * 同一路径与上下级路径上的写入、移动、删除与建目录，不论从哪个视图来，一件做完再做下一件，同时发起的谁先做不定；别的路径上的并行，目录一次建一处。
 * 写入、移动、删除与新建目录之前先交给记录方（{@link MutationRecorder}）
 */
export interface LocalFiles {
  /** 列目录：读不得的项（读写都要批的、经链接指到范围外的）不列；path 是目录的真实路径接上名字；先目录后文件，各按名字排 */
  list(path: string): Promise<LocalEntry[]>;
  stat(path: string): Promise<LocalStat>;
  /**
   * 路径本身，不经任何链接：最后一段是链接时不跟随（指向的不在了的链接也取得到），上级里有链接的（经它到的是别处）算不存在；不存在时抛带
   * `code: 'ENOENT'` 的错误
   */
  lstat(path: string): Promise<LocalItem>;
  /**
   * 目标不存在时抛带 `code: 'ENOENT'` 的错误（{@link isStorageNotFound} 认）；readFile 与 createReadStream 只读普通文件，目录、
   * 命名管道、设备等抛错（命名管道打开时要等写入方，设备读不到头）
   */
  readFile(path: string, encoding?: BufferEncoding): Promise<string | Buffer>;
  createReadStream(path: string): Promise<Readable>;
  /**
   * 自动建上级目录，原子写；交回写入的真实路径。data 给函数时，轮到这次写、判过目标之后才调它取内容，参数是要写的真实路径：读原文、
   * 改、写回要当一件事做的在它里面按这个路径读（按自己手上的写法读，其间路径上的链接换了指向时读到的是别的文件），读到之后到写完，
   * 别的改动排在后面；它抛的错原样抛出，什么都不写。它里面不能再经视图改这个路径与它的上下级路径（会等自己）。exclusive 为真时目标
   * 已存在就抛错、不覆盖（同 move）；mode 是写成的文件的权限位（低 9 位），不给时覆写沿用原文件的，新建按默认
   */
  writeFile(
    path: string,
    data: string | Buffer | ((target: string) => Promise<string | Buffer>),
    options?: { readonly exclusive?: true; readonly mode?: number },
  ): Promise<string>;
  /**
   * 目标已存在时抛错（大小写不敏感的卷上只改大小写的移动，目标就是源本身，照常改名），自动建目标的上级目录；交回两端的真实路径。
   * 移到命令此刻不经批准写不了的位置（凭据的 {@link ReachCredential.require} 不给 approve 时不放行的）时，移过去的普通文件（是目录的
   * 连同其下）各另写一份换上，内容、权限位与修改时间照旧：命令先前给它们留的别的名字（硬链接）、开着的描述符改不到换上的。有一个读不出、
   * 换不成的抛错，整个放回原处；文件多、大的要写一阵，这期间 signal 中止的也放回原处，抛中止的原因
   */
  move(from: string, to: string, options?: { readonly signal?: AbortSignal }): Promise<{ from: string; to: string }>;
  /** 递归建，已存在时（指到目录的链接也算）不做什么；交回真实路径。mode 是新建的最后一级的权限位（低 9 位），不给时按默认 */
  mkdir(path: string, options?: { readonly mode?: number }): Promise<string>;
  /** 目录连同其下一起删；交回删掉的真实路径 */
  delete(path: string): Promise<string>;
  /** 只删空目录：不存在、不是目录、不空时分别抛 code 为 ENOENT、ENOTDIR、ENOTEMPTY 的错，什么都不动 */
  rmdir(path: string): Promise<void>;
}

/** 视图为一次改动给记录方的只读者：读法同这个视图，只是这次要改的路径与它下面的不按凭据的读许可（批了写、没批读的也备份得上） */
export type MutationReader = Pick<LocalFiles, 'lstat' | 'createReadStream'>;

/**
 * 一次记下了的改动怎样了：done 做完了；undone 没做成，什么都没动过；partial 没做成，可能已经动了一部分（目录删到一半）
 */
export type MutationOutcome = 'done' | 'undone' | 'partial';

/** 移动时另写了一份换上的一个普通文件（见 {@link LocalFiles.move}）：was 是原来的编号，now 是换上的，path 是它此刻在哪 */
export interface RenewedFile {
  readonly was: string;
  readonly now: LocalItem;
}

/**
 * 记录本机文件视图的改动：视图每次改动之前调一次，等它备份完再动手。path 是要改的真实路径，toPath 是移动到的，原内容经 files 读；
 * mkdir 是新建一个目录（自动建的上级逐级各调一次、从上往下），rmdir 是删一个空目录。交回的函数报这次改动怎样了，做没做成视图都调它一次，
 * 等它完了才算这次改动做完，renewed 是这次移动里另写了一份换上的文件（没移成、放回了原处的也报），没有的不给；不记的为 undefined
 */
export type MutationRecorder = (
  path: string,
  op: 'write' | 'delete' | 'rename' | 'mkdir' | 'rmdir',
  files: MutationReader,
  toPath?: string,
) => Promise<((outcome: MutationOutcome, renewed?: readonly RenewedFile[]) => Promise<void>) | undefined>;

/**
 * StorageService 的职责定位：
 *
 * 1) **命名根**：把几个目录起一个稳定名字（{@link STORAGE_ROOTS}），让上层用 URI（`name:/path`）表示文件，
 *    而不是把绝对路径硬编码到配置或工具调用里。
 * 2) **路径解析**：对 storage URI 做规范化、根内 `..` 穿越保护、symlink realpath 校验。
 *    这是为防止上层代码意外越界（防 bug），不是用来对抗恶意子进程。
 * 3) **审计点**：写、建目录、移动、删与按流读都经过 logger，便于事后排查；别的读不全记，日志不能当读的完整记录。
 *
 * 它**不是**沙箱：`resolveLocalPath` 一旦把绝对路径交给子进程，
 * 子进程可以访问当前 OS 用户能访问的任何文件。真正的隔离应该靠 OS 用户权限、容器或 OS 级沙箱，
 * 不应该指望这一层。
 */
export interface StorageService {
  list(uri: string): Promise<StorageListResult>;
  stat(uri: string): Promise<StorageStat>;
  /**
   * 读取整个文件。目标不存在时，提供者抛出带 `code: 'ENOENT'` 的错误（list / stat / delete 等
   * 按路径定位的方法同理）；其它失败（权限、根不可读等）不得用这个 code。消费方用
   * {@link isStorageNotFound} 区分「不存在」与「读不出」。
   */
  readFile(uri: string, encoding?: BufferEncoding): Promise<string | Buffer>;
  /**
   * 可选：按字节区间读取文件（[start, end) 半开区间）。为大文件的窗口化访问
   * （日志尾读等）而设，避免整文件载入内存。提供者未实现时业务层的 readFileRange 抛错——
   * 调用方应 try/catch 回退到 readFile。
   */
  readFileRange?(uri: string, start: number, end: number): Promise<Buffer>;
  createReadStream(uri: string): Promise<StorageReadStreamResult>;
  writeFile(uri: string, data: string | Buffer, options?: StorageWriteOptions): Promise<void>;
  /**
   * 创建目录（递归，自动建所有缺失的父目录；已存在则幂等无操作）。约束在存储根内
   * （拒宿主绝对路径 / `..` 逃逸）。返回创建的目录 URI。
   * 不支持创建目录的根实现为抛错。
   */
  mkdir(uri: string): Promise<string>;
  delete(uri: string): Promise<void>;
  /**
   * 把 storage URI 解析为本机绝对路径，给必须按本机路径读写的一方用：子进程，以及自己打开文件的插件
   * （数据库文件、只追加的记录）。
   *
   * 注意：解析过程会校验目标位于声明的根内，但**不会限制后续子进程的访问范围**。
   * 调用方必须自觉只把这条路径用作"工作目录/起点"，不要把它当成沙箱边界。
   */
  resolveLocalPath?(uri: string, access?: 'read' | 'write'): Promise<string>;
  /**
   * 监听某个 URI（文件或目录）下的变化。返回取消监听的函数。
   *
   * - 目录 URI（如 `self:/demo`）：递归监听其下所有文件/子目录。
   * - 文件 URI（如 `data:/persona.yaml`）：仅监听该文件本身。
   * - 认的是地址，不是当时在那里的那一个：监听的文件、目录或它的上级被换掉（删了再放、改名换上）时报一次变化，之后照样报换上来的
   *   那一个的变化。
   * - 后端可能对事件做去抖处理，没有变化时也可能报：调用方不应假定一次写操作必定对应一次事件，收到就照现状重读。
   * - 远程/纯虚拟根可能不支持，此时方法本身可能不存在或调用抛错。
   */
  watch?(uri: string, listener: StorageWatchListener): StorageUnwatch;
  /**
   * 按一张触及凭据开一份本机文件视图；不带品牌符号的（不是触及插件签发的）抛错。这个视图的改动交给 record 记，不给时交给此刻在场的
   * 检查点。存储地址的各方法不经它，也不记
   */
  local?(credential: ReachCredential, record?: MutationRecorder): LocalFiles;
}

import { defineService } from '@aalis/core';
import { configError, parseInstanceId } from '@aalis/schema-config';
import { type TextRef, toSource } from '@aalis/schema-i18n';
import { t } from './texts.js';

/** 存储 URI 的 scheme 文法：`<root>:/<path>`，root 以字母开头 + 字母/数字/下划线/连字符。 */
const STORAGE_URI_RE = /^[a-zA-Z][a-zA-Z0-9_-]*:\//;
/** 非 storage 的保留 scheme：这些 `:/` 形态另有专门读取路径（网络服务的 fetchUntrusted / readExternalFile），不算 storage URI。 */
const RESERVED_URI_SCHEMES = new Set(['http', 'https', 'file']);

/**
 * 判定字符串是否为 storage URI（`<root>:/path`）—— 权威文法，全体消费者（onebot/media/asr）复用，
 * 勿各自重抄。与之区分：http/https/file URL（保留 scheme）、标准 data-URI `data:<mime>;base64,...`。
 *
 * `data:` 的歧义由文法天然区分——storage 根 `data` 写作 `data:/...`（冒号后紧跟 `/`，正则匹配）；
 * 标准 data-URI 是 `data:image/...;base64,...`（冒号后跟 MIME，正则不匹配）。
 */
export function isStorageUri(s: string): boolean {
  if (!STORAGE_URI_RE.test(s)) return false;
  const scheme = s.slice(0, s.indexOf(':')).toLowerCase();
  return !RESERVED_URI_SCHEMES.has(scheme);
}

/**
 * 判定字符串是否为网址（`http://`、`https://`）—— 与 isStorageUri 同一份文法的另一半，全体消费者复用，勿各自重抄。
 * 协议名按 URL 规范不分大小写（`HTTPS://…` 也是网址，与保留 scheme 按小写比同一口径）；不去首尾空白，由调用方先规整
 */
export function isWebUrl(s: string): boolean {
  return /^https?:\/\//i.test(s);
}

/**
 * 判定 storage 操作抛出的错误是否表示「目标不存在」—— 契约级判据，全体消费者复用，勿各自重抄。
 *
 * 只认 `code` 为 `'ENOENT'`（提供者不存在时都带它，见 {@link StorageService.readFile}）：文案里带 not found 的其它错误
 * （EACCES 等）、没有 code 的错误都不算，判为读失败而非不存在。
 */
export function isStorageNotFound(err: unknown): boolean {
  return (err as { code?: unknown } | null | undefined)?.code === 'ENOENT';
}

/**
 * 存储地址的根（`data:/images/x.jpg` → `data`）。不是存储地址的，与形似存储地址而根不在 {@link STORAGE_ROOTS} 里的交回
 * undefined
 */
export function storageRootOf(value: string): StorageRoot | undefined {
  if (!isStorageUri(value)) return undefined;
  const root = value.slice(0, value.indexOf(':'));
  return (STORAGE_ROOTS as readonly string[]).includes(root) ? (root as StorageRoot) : undefined;
}

/** 文件不签发界面下载句柄的根：data 里有 WebUI 的登录口令与审计，pluginData 是各插件的私有目录，logs 里写着聊天内容与调用记录 */
const UNSIGNED_ROOTS: ReadonlySet<StorageRoot> = new Set(['data', 'pluginData', 'logs']);

/** 能不能给这个存储地址签发界面下载用的句柄：根在表里，且不是上面三个。会话条目与页面单元格的文件句柄共用这一条 */
export function canIssueFileHandle(uri: string): boolean {
  const root = storageRootOf(uri);
  return root !== undefined && !UNSIGNED_ROOTS.has(root);
}

/**
 * 宿主机绝对路径（`/abs`、`C:\path`、`C:/path`、Windows 共享目录的 `\\host\share`）：不是存储地址。
 * Windows 盘符文法与单字母根名冲突，一律按盘符认（根名文法见 docs/concepts/storage-uri-grammar.md）
 */
export function isHostAbsolutePath(input: string): boolean {
  return /^(?:\/|\\\\|[a-zA-Z]:[\\/])/.test(input);
}

/**
 * 一句话里本机绝对路径从哪里起：`/` 与 `\\` 前面是句首、空白、引号、左括号、等号、冒号、逗号这类分隔的才是，接在别的字后面的是相对路径
 * 或存储地址里的一层；盘符与 `file://` 不会是相对路径，前面不是英文字母就是
 */
const PATH_START = String.raw`(?:(?<![a-z])(?:(?:file:\/{2,3})?[a-z]:[\\/]|file:\/\/)|(?<=^|[\s'"\x60(\[{<>=:,;|]|(?![!-~\p{Pe}\p{Pf}])\p{P})(?:\/|\\\\))`;
/** 名字里的一个字：不是空白、引号、尖括号、圆括号、中文标点与 stops 里的 */
const nameChar = (stops: string) => String.raw`(?!(?![!-~])\p{P})[^\s'"\x60<>()${stops}]`;
/** 没引号的一段到哪里止。名字里的撇号（`it's`）、里面没有斜杠而后面还接着名字的一对括号（`资料(1)/a`）不断开 */
const nameRun = (stops = '') =>
  String.raw`(?:${nameChar(stops)}|'(?=\w)|\p{Ps}(?:${nameChar(String.raw`${stops}\\/`)})*\p{Pe}(?=[\w.?&=\\/%#-]))*`;
/** 引号里的一整段。后面还接着字的不是配对的引号，是名字里的撇号 */
const QUOTED_PATHS = ["''", '""', '``', '“”', '‘’', '「」', '『』'].map(([open, close]) => {
  const end = String.raw`${close}(?![\p{Script=Latin}\d_])`;
  return `(?<=${open})${PATH_START}(?:(?!${end}|${open}${PATH_START})[^\n])*(?=${end})`;
});
/** 报错里的位置：网址、本机绝对路径，以及要原样留着的存储地址与别的协议的网址 */
const LOCATION = [
  String.raw`https?:\/\/${nameRun()}`,
  ...QUOTED_PATHS,
  PATH_START + nameRun(',;:'),
  String.raw`(?<![\w-])(?:[a-z][\w-]*:\/\/|(?:${STORAGE_ROOTS.join('|')}):\/)${nameRun(',;:')}`,
].join('|');

/** 本机绝对路径的末段；没有目录的（`/stop`、`C:\`）原样 */
function lastSegment(path: string): string {
  const segments = path.split(/[\\/]/).filter(Boolean);
  return segments.length > 1 ? segments[segments.length - 1] : path;
}

/**
 * 报错的原因写给模型、群里或网页看时，去掉里面的位置：网址只留主机名（路径与查询串里可能有签名，前面可能带账号密码；写错的写成 …），
 * 本机的绝对路径（至少有一层目录的）只留末段，存储地址与相对路径不动。路径从哪里起见 PATH_START；引号里的到配对的引号为止，没引号的
 * 到空白、引号、括号、中文标点为止（路径另加英文的逗号、分号、冒号）。手里有出错的地址的（文件本身，或它所在的目录）都交给 addresses，
 * 照它们认：里面有空格的，只看这句话分不出它到哪里为止。没有要去的原样交回，文字对象照旧可译；有的交回去掉之后的原文
 */
export function withoutLocations(reason: string | TextRef, ...addresses: string[]): string | TextRef {
  const source = toSource(reason);
  // 手里的地址先认，后面还接着的一截算在它里面
  const known = addresses
    .map(address => address.replace(/^file:\/\/(?:\/(?=[a-z]:))?/i, ''))
    .filter(a => isWebUrl(a) || isStorageUri(a) || (isHostAbsolutePath(a) && lastSegment(a) !== a))
    .map(a => {
      const literal = a.replace(/[\\^$.*+?()[\]{}|/]/g, String.raw`\$&`);
      return String.raw`(?:file:\/{2,3})?${literal}${nameRun(isWebUrl(a) ? '' : ',;:')}`;
    });
  const shown = source.replace(new RegExp([...known, LOCATION].join('|'), 'giu'), found => {
    if (isWebUrl(found)) return URL.parse(found)?.hostname ?? '…';
    return isHostAbsolutePath(found) || /^file:\/\//i.test(found) ? lastSegment(found) : found;
  });
  return shown === source ? reason : shown;
}

/**
 * 把配置里的路径/裸名归一为 storage URI —— 契约级文法，全体消费者复用，勿各自重抄。
 * - 本机路径（宿主机绝对路径与数据目录简写 `~/…`）→ 抛配置错误（不带堆栈），写明要填 storage URI 并举例：
 *   首段当根名只会撞上「未知存储根」，而首段恰好与某个根同名时（如 `/data/x`）会悄悄落到那个根里。
 * - 已是 storage URI（含 `:/`）→ 原样返回。
 * - `foo/bar`（含 `/`，可带前导 `./`）→ `foo:/bar`（首段当根名）。
 * - `name`（单段裸名）→ `<fallbackRoot>:/name`（默认归 data 根相对路径，而非把裸名当根名——
 *   后者会让提供者抛「未知存储根」）。
 * 空输入留给调用方各自处理（各包默认文件名不同）。
 */
export function toStorageUri(input: string, fallbackRoot = 'data'): string {
  const s = input.trim();
  if (isHostAbsolutePath(s) || /^~[\\/]/.test(s)) {
    const example = `${fallbackRoot}:/${s.split(/[\\/]/).filter(Boolean).at(-1) ?? ''}`;
    throw configError(t('hostPath', { example, path: s }));
  }
  if (s.includes(':/')) return s;
  const cleaned = s.replace(/^\.\/+/, '');
  const idx = cleaned.indexOf('/');
  return idx > 0 ? `${cleaned.slice(0, idx)}:/${cleaned.slice(idx + 1)}` : `${fallbackRoot}:/${cleaned}`;
}

export interface ParsedStorageUri {
  root: string;
  /** 不含前导 `/`；空数组表示根目录 `<root>:/` */
  segments: string[];
}

/** 归一化路径段：消除空段、`.`、`..`（`..` 在根处 clamp，永不越过 root）。 */
function normalizeSegments(input: readonly string[]): string[] {
  const out: string[] = [];
  for (const seg of input) {
    if (!seg || seg === '.') continue;
    if (seg === '..') {
      if (out.length > 0) out.pop();
      continue;
    }
    out.push(seg);
  }
  return out;
}

/** 拆分完整 storage URI 为根名 + 路径段。仅接受 `<根名>:/<相对路径>`。 */
export function parseStorageUri(uri: string): ParsedStorageUri {
  const idx = uri.indexOf(':/');
  if (idx <= 0) {
    throw new Error(`存储 URI 不合法：「${uri}」（应为 <根名>:/<相对路径>，例如 workspace:/notes/a.md）`);
  }
  return { root: uri.slice(0, idx), segments: normalizeSegments(uri.slice(idx + 2).split('/')) };
}

// ----- 服务描述符 -----

/** 业务层恒定义的几个可选方法：选中的那一家不支持时由调用本身抛错，调用方无需判存在 */
type StorageMethods = StorageService &
  Required<Pick<StorageService, 'resolveLocalPath' | 'readFileRange' | 'watch' | 'local'>>;

/**
 * 本插件在某个根下的目录上的存储视图：私有目录 {@link BoundStorage.own} 与内容目录 {@link BoundStorage.content}。目录名是
 * 包名去掉 `plugin-` 前缀：`@aalis` 与不带作用域的包只取包名（`@aalis/plugin-foo` → `foo`），别的作用域另带作用域、
 * 以 `+` 相连（`@acme/plugin-foo` → `acme+foo`，npm 包名里没有 `+`，两个作用域的同名插件不共用目录）；取不出单段
 * 目录名的插件名在绑定时抛错。多实例共用这个目录、由插件自己分子目录。方法与 {@link StorageService} 相同，路径参数
 * 相对这个目录：规范化之后越出目录的（`..` 越过目录）、宿主机绝对路径与存储地址都抛错，空路径即目录本身
 * （`own.delete('')` 删掉整个私有目录）；返回值里的地址是完整的存储地址。
 */
export type PluginDirStorage = Omit<StorageMethods, 'local'> & {
  /** 相对路径对应的完整存储地址（要交给别处、写进记录时用）；不给即目录本身 */
  uri(path?: string): string;
};

/** `storage` 的业务层：调用转发给选中的那一家，另带本插件的两个目录 */
export interface BoundStorage extends StorageMethods {
  /** 私有目录 `pluginData:/<目录名>/`：插件自己的运行数据。依赖名叫 pluginData 的根 */
  readonly own: PluginDirStorage;
  /**
   * 内容目录 `self:/<目录名>/`：存下来就会自己生效、owner 与她都会读改的内容（人设、技能、用户工具、子代理类型与工作流定义）。
   * 依赖名叫 self 的根，就像 own 依赖 pluginData
   */
  readonly content: PluginDirStorage;
}

/** 插件名 → 目录名（规则见 {@link PluginDirStorage}） */
function pluginDirName(moduleName: string): string {
  const scoped = /^@([^/]+)\/(.*)$/.exec(moduleName);
  const name = (scoped ? scoped[2] : moduleName).replace(/^plugin-/, '');
  const dir = !scoped || scoped[1] === 'aalis' ? name : `${scoped[1]}+${name}`;
  if (!name || name === '.' || name === '..' || /[/\\]/.test(dir)) {
    throw new Error(`插件名「${moduleName}」取不出目录名（要是单段、不是 . 或 ..）`);
  }
  return dir;
}

/** 根 root 下插件目录 dir 里的相对路径 → 完整存储地址；越不出目录 */
function pluginDirUri(root: string, dir: string, path: string): string {
  if (isHostAbsolutePath(path) || STORAGE_URI_RE.test(path)) throw new Error(`插件目录只收相对路径：${path}`);
  const segments: string[] = [];
  for (const segment of path.split(/[\\/]/)) {
    if (!segment || segment === '.') continue;
    if (segment !== '..') segments.push(segment);
    else if (segments.pop() === undefined) throw new Error(`路径越出插件的 ${root}:/${dir}/：${path}`);
  }
  return `${root}:/${[dir, ...segments].join('/')}`;
}

/** 根 root 下插件目录 dir 上的视图：每个方法把相对路径换成完整地址，转给业务层 */
function pluginDir(methods: StorageMethods, root: string, dir: string): PluginDirStorage {
  const uri = (path = '') => pluginDirUri(root, dir, path);
  return {
    uri,
    list: path => methods.list(uri(path)),
    stat: path => methods.stat(uri(path)),
    readFile: (path, encoding) => methods.readFile(uri(path), encoding),
    readFileRange: (path, start, end) => methods.readFileRange(uri(path), start, end),
    createReadStream: path => methods.createReadStream(uri(path)),
    writeFile: (path, data, options) => methods.writeFile(uri(path), data, options),
    mkdir: path => methods.mkdir(uri(path)),
    delete: path => methods.delete(uri(path)),
    resolveLocalPath: (path, access) => methods.resolveLocalPath(uri(path), access),
    watch: (path, listener) => methods.watch(uri(path), listener),
  };
}

export const storage = defineService<StorageService, BoundStorage>('storage', port => {
  const provider = port.provider;
  const supported = <K extends 'resolveLocalPath' | 'readFileRange' | 'watch' | 'local'>(
    name: K,
  ): StorageMethods[K] => {
    const method = provider[name];
    if (typeof method !== 'function') throw new Error(`存储提供者不支持 ${name}`);
    return method as StorageMethods[K];
  };
  const extra: Pick<StorageMethods, 'resolveLocalPath' | 'readFileRange' | 'watch' | 'local'> = {
    resolveLocalPath: (uri, access) => supported('resolveLocalPath')(uri, access),
    readFileRange: (uri, start, end) => supported('readFileRange')(uri, start, end),
    watch: (uri, listener) => supported('watch')(uri, listener),
    local: (credential, record) => supported('local')(credential, record),
  };
  const methods: StorageMethods = Object.assign(Object.create(provider) as StorageMethods, extra);
  const dir = pluginDirName(parseInstanceId(port.id).moduleName);
  return Object.assign(methods, {
    own: pluginDir(methods, 'pluginData', dir),
    content: pluginDir(methods, 'self', dir),
  });
});

/** 一次调用要碰的一个目标；写的一项里，dir 为要建的是目录，整个换掉的（whole）与它之外的是写文件 */
export type LocalRequest = ReachRequest & { readonly dir?: true };

/** 碰本机的一次工具调用（{@link localCall}）：模型给的路径经凭据的 at 取绝对路径 */
export interface LocalCall {
  readonly credential: ReachCredential;
  /** 这次调用要碰的全部目标先经 {@link refuseLinks} 看过，再一起交判定，过了开本机文件视图；不许时抛错，消息是回给模型的话 */
  open(requests: readonly LocalRequest[]): Promise<LocalFiles>;
}

/**
 * 要写的文件、要建的目录那里现在是链接的，不交判定就抛错，消息是回给模型的话：视图不写链接，批了也做不成；判定跟随链接，卡上与拒的话里会写出
 * 它指到哪。要建目录、链接指到目录的除外：算已经在了；指到的地方读不得的，看不出是不是目录，照跟随链接的判。
 *
 * 这个路径自己读不得的，不说那里是不是链接：要写的文件改成判它本身，同一次里读它的那一项也是；要建的目录照跟随链接的判，指到目录的批了
 * 就算已经在了。交回要交判定的各项。{@link LocalCall.open} 先经它；与命令一起交判定的，自己先经它
 */
export async function refuseLinks(
  credential: Pick<ReachCredential, 'permitted'>,
  files: Pick<LocalFiles, 'lstat' | 'stat'>,
  requests: readonly LocalRequest[],
): Promise<ReachRequest[]> {
  /** 要写的文件里自己读不得的 */
  const unseen = new Set<string>();
  await Promise.all(
    requests.map(async request => {
      if (request.effect !== 'write' || request.whole) return;
      const { path, dir } = request;
      const at = await credential.permitted('read', path, true);
      if (at === undefined) {
        if (!dir) unseen.add(path);
        return;
      }
      if ((await files.lstat(at).catch(() => undefined))?.link === undefined) return;
      if (dir) {
        const target = await credential.permitted('read', path);
        if (target === undefined || (await files.stat(target).catch(() => undefined))?.isDirectory) return;
      }
      throw new Error('不允许写入符号链接');
    }),
  );
  return requests.map(({ dir, ...request }) =>
    'path' in request && unseen.has(request.path) ? { ...request, whole: true } : request,
  );
}

/**
 * 碰本机的一次调用：触及按这次调用签发凭据，要碰的全部目标一起经 approveFor 交判定，过了经存储开本机文件视图。call 是工具的
 * 调用上下文；不在工具调用里的（如回复里的媒体标记）没有可挂审批的调用，给一个自己判、不出卡的 approveFor
 */
export async function localCall(
  deps: { readonly reach: Pick<ReachService, 'forCall'>; readonly storage: Pick<BoundStorage, 'local'> },
  call: Parameters<ReachService['forCall']>[0] & {
    readonly approveFor: NonNullable<Parameters<ReachCredential['require']>[1]>;
  },
): Promise<LocalCall> {
  const credential = await deps.reach.forCall(call);
  return {
    credential,
    async open(requests) {
      const judged = await refuseLinks(credential, deps.storage.local(credential), requests);
      const verdict = await credential.require(judged, call.approveFor);
      if (!verdict.allowed) throw new Error(verdict.message);
      return deps.storage.local(credential);
    },
  };
}

/**
 * 经本机文件视图读一个文件，最多读进 limit 个字节：从同一个读流读，读到超过 limit 就停下、关掉读流，交回已读到的字节数（大于
 * limit，文件至少这么大）；没超过的交回整份内容。读进内存的至多是 limit 加读流缓冲的量。先按 stat 判过大小再读的调用方用它兜住
 * 判过之后文件变大的情形
 */
export async function readLocalFileWithin(
  files: Pick<LocalFiles, 'createReadStream'>,
  path: string,
  limit: number,
): Promise<Buffer | number> {
  const chunks: Buffer[] = [];
  let size = 0;
  for await (const chunk of await files.createReadStream(path)) {
    size += (chunk as Buffer).length;
    // 提前返回时 for await 关掉读流
    if (size > limit) return size;
    chunks.push(chunk as Buffer);
  }
  return Buffer.concat(chunks);
}
