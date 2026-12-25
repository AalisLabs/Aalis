// ============================================================
// @aalis/util-node-nofollow — 按判过的真实路径碰磁盘，判过之后路径上哪一级被换成符号链接都不跟过去
//
// 本机的路径先取真实路径、判许不许，再交给系统调用。这中间沙箱里的命令可能把其中一级换成指到别处的链接，照原来的写法交，读写就
// 落到了没判过的地方。Node 没有 openat 这类从打开的目录起算的调用，各系统的做法：
// - macOS：内核认 `/.nofollow/<目录>`，解析时路径上任何一级是链接就报 ELOOP；
// - Linux：先打开目录，核打开的就是判过的那一个，再经 `/proc/self/fd/<句柄>` 进去，之后原处换成什么都不相干；
// - 别的（Windows，15.1 及以前的 macOS，没有 /proc 的 Linux）：原样交，换成链接时跟得过去。
// ============================================================

import { isUtf8 } from 'node:buffer';
// biome-ignore lint/style/noRestrictedImports: 碰的是调用方判过的本机路径，不在存储根里；载入时探系统有没有这两种写法要同步取
import { closeSync, constants, type Dirent, existsSync, open as openFile, readlinkSync } from 'node:fs';
// biome-ignore lint/style/noRestrictedImports: 删的是调用方判过的本机路径，不在存储根里
import { type FileHandle, lstat, open as openHandle, readdir, rename, rmdir, unlink } from 'node:fs/promises';
import { basename, dirname, join, sep } from 'node:path';
import { promisify } from 'node:util';

const PREFIX = process.platform === 'darwin' && existsSync('/.nofollow/') ? '/.nofollow' : '';
const HOLDS = process.platform === 'linux' && existsSync('/proc/self/fd');

// 打开要按路径查盘，异步做。核对（读 /proc）与关闭只动内存里的，同步做：一次操作只多走一趟线程池
const open = promisify(openFile);

/** 只用来定位目录的打开方式：O_PATH（Node 没有导出它）不要读权限，进得去就行 */
const LOCATE = 0o10000000 | constants.O_DIRECTORY;

const inside = (fd: number) => `/proc/self/fd/${fd}`;

const bytesOf = (path: string | Buffer) => (typeof path === 'string' ? Buffer.from(path) : path);

/** 目录 at 下名叫 name 的一项。Linux 上的名字可以不是 UTF-8，解成字符串就找不到它：这样的（{@link nameOf}）交字节，接出来的也是字节 */
export const under = (at: string | Buffer, name: string | Buffer): string | Buffer =>
  typeof at === 'string' && typeof name === 'string'
    ? join(at, name)
    : Buffer.concat([bytesOf(at), Buffer.from(sep), bytesOf(name)]);

/** 按字节读出来的名字（readdir、opendir 的 encoding 给 buffer）：是 UTF-8 的交字符串，不是的原样交字节 */
export const nameOf = (raw: Buffer): string | Buffer => (isUtf8(raw) ? raw.toString() : raw);

/** 打开的目录此刻在哪；整条路径长过系统上限（经过链接打开的可以）时读不出来 */
function whereIs(fd: number): Buffer | undefined {
  try {
    return readlinkSync(inside(fd), 'buffer');
  } catch {
    return undefined;
  }
}

/** 打开 dir 本身，路径上有链接的报 ELOOP；整条路径长过系统上限的照系统报 ENAMETOOLONG */
async function hold(dir: string | Buffer): Promise<number> {
  const bytes = bytesOf(dir);
  const fd = await open(dir, LOCATE);
  if (whereIs(fd)?.equals(bytes)) return fd;
  closeSync(fd);
  // 打开的不是这个写法：经过了链接，或在不分大小写的文件系统上只差大小写。从根起一级一级不跟随链接地打开，分得清
  let at = await open('/', LOCATE);
  // latin1 一个字节一个字符：切开再换回去，名字不是 UTF-8 的也原样
  for (const name of bytes.toString('latin1').split('/').filter(Boolean)) {
    const upper = at;
    try {
      at = await open(under(inside(upper), Buffer.from(name, 'latin1')), LOCATE | constants.O_NOFOLLOW);
    } catch (err) {
      const { code, message } = err as NodeJS.ErrnoException;
      const link = code === 'ENOTDIR';
      const why = link ? 'ELOOP: too many symbolic links encountered' : message.slice(0, message.indexOf(', open '));
      throw Object.assign(new Error(`${why}, open '${dir}'`), { code: link ? 'ELOOP' : code });
    } finally {
      closeSync(upper);
    }
  }
  return at;
}

/**
 * 在判过的目录 dir 里做一件事。call 收这个目录交给系统调用的写法，只在 call 没落定时有效；它下面的一项接上分隔符与名字，那一项
 * 本身是不是链接由 call 自己管。系统调用的报错里（文字与 path、dest 两项）换回原来的路径。写成字节的 dir 只在 Linux 上有（见
 * {@link under}）
 */
export async function inDir<T>(dir: string | Buffer, call: (at: string) => Promise<T>): Promise<T> {
  const held = HOLDS ? await hold(dir) : undefined;
  // 根目录换不成链接，不加前缀：加了之后结尾带着斜杠，接出来的写法换不回来
  const at = held !== undefined ? inside(held) : dir === '/' ? dir : `${PREFIX}${dir}`;
  try {
    return await call(at);
  } catch (err) {
    if (err instanceof Error) {
      const failure = err as Error & { path?: unknown; dest?: unknown };
      for (const key of ['message', 'path', 'dest'] as const) {
        const said = failure[key];
        // 没有要换的不写：有的错文字只读（中止信号缺省的原因）
        if (typeof said !== 'string' || !said.includes(at)) continue;
        failure[key] =
          said === at
            ? `${dir}`
            : said
                .replaceAll(`${at}${sep}`, () => (String(dir).endsWith(sep) ? `${dir}` : `${dir}${sep}`))
                .replaceAll(`'${at}'`, () => `'${dir}'`);
      }
    }
    throw err;
  } finally {
    if (held !== undefined) closeSync(held);
  }
}

/**
 * 对判过的路径 path 这一项本身做一件事：call 要用不跟随最后一段的调用（lstat、readlink、mkdir、rename、unlink、rmdir，带
 * O_NOFOLLOW 或独占的 open）。mkdir 不带 recursive：按住的目录被别人删掉时，Node 在 Linux 上一直重试、不返回
 */
export const atEntry = <T>(path: string, call: (at: string) => Promise<T>): Promise<T> =>
  inDir(dirname(path), at => call(`${at}${sep}${entryName(path)}`));

/**
 * path 在装着它的目录（dirname）里叫什么，根目录是空串。Windows 上网络共享的根 `\\server\share`，dirname 是它自己，basename 却是
 * share：接起来成了里面的一项
 */
export const entryName = (path: string): string => (dirname(path) === path ? '' : basename(path));

/**
 * 打开判过的 path 要读。它自己换成了链接的报错；以不阻塞的方式打开：换进来的命名管道不挂住，是不是普通文件由调用方按打开的句柄核
 */
export const openToRead = (path: string): Promise<FileHandle> =>
  atEntry(path, at => openHandle(at, constants.O_RDONLY | constants.O_NONBLOCK | constants.O_NOFOLLOW));

/** 目录里的一项：名字不是 UTF-8 的交字节（见 {@link nameOf}），类型是它本身的（是链接的算链接） */
type Listed = Pick<Dirent, 'isDirectory' | 'isFile' | 'isSymbolicLink' | 'isSocket' | 'isFIFO'> & {
  readonly name: string | Buffer;
};

/** 目录 at（交给系统调用的写法）里的各项。逐项查类型时刚被删掉的跳过；另有查不到的交给 missed：它交回当成哪一种，交回 undefined 的跳过，缺省照抛 */
export async function entriesOf(
  at: string,
  missed: (err: unknown) => Promise<Omit<Listed, 'name'> | undefined> = err => Promise.reject(err),
): Promise<Listed[]> {
  let entries: Listed[] = [];
  /** 类型要自己查的 */
  let untyped: Array<string | Buffer>;
  try {
    const raw = await readdir(at, { withFileTypes: true, encoding: 'buffer' });
    entries = raw.map(entry => Object.assign(entry, { name: nameOf(entry.name) }));
    if (process.platform !== 'win32') return entries;
    // 带重分析点的一律报成链接，同步盘的根文件夹（主目录下的 OneDrive）也带着；里面的，系统不让 Node 看到（Windows 11 上量过）
    untyped = entries.filter(entry => entry.isSymbolicLink()).map(({ name }) => name);
    entries = entries.filter(entry => !entry.isSymbolicLink());
  } catch {
    // 文件系统不给各项的类型时，Node 逐项补查，有一项查不到就整个目录报它的错。只读名字，自己逐项查；目录自己读不了的，读名字时照样报
    untyped = (await readdir(at, { encoding: 'buffer' })).map(nameOf);
  }
  await doEach(untyped, async name => {
    const own = await lstat(under(at, name)).catch(err => (absent(err) ? undefined : missed(err)));
    if (own) entries.push(Object.assign(own, { name }));
  });
  return entries;
}

/** 交给系统调用的路径至多这么多字节：macOS 的上限是 1024，含结尾的空字节，别的系统更长 */
const PATH_BYTES = 1023;

/** {@link doEach} 同时在做的至多这么多：删一棵树时同时删的目录、同一个目录里同时删的文件各算各的 */
const WIDTH = 8;

/** 一个目录里的一项 */
interface Child {
  readonly upper: string | Buffer;
  readonly name: string | Buffer;
}

const atChild = <T>({ upper, name }: Child, call: (at: string | Buffer) => Promise<T>): Promise<T> =>
  inDir(upper, at => call(under(at, name)));

const absent = (err: unknown) => (err as NodeJS.ErrnoException).code === 'ENOENT';

/**
 * 查一项的属性报的错，是 Windows 系统自己也打不开它（unix socket 的文件这类）：读、写、查属性都不行，只删得掉。没有权限的不是，报 EPERM
 */
export const unopenable = (err: unknown): boolean =>
  process.platform === 'win32' && (err as NodeJS.ErrnoException).code === 'EACCES';

/** 查不到是什么的（如 {@link unopenable} 的）当成文件删：删不掉的报删它的错 */
const unknown = async () => {
  const no = () => false;
  return { isDirectory: no, isFile: no, isSymbolicLink: no, isSocket: no, isFIFO: no };
};

/** 删 own 这个目录自己：删掉了交回 true，里面有东西的 false，别的（上级不可写、是挂载点）照抛。删掉了、挪动了的说一声 touched */
const removeEmpty = (own: Child, touched: () => void): Promise<boolean> =>
  atChild(own, at => rmdir(at)).then(
    () => {
      touched();
      return true;
    },
    (err: NodeJS.ErrnoException) => {
      // sshfs 对有东西的目录报 EPERM
      if (['ENOTEMPTY', 'EEXIST', 'EPERM'].includes(err.code ?? '')) return false;
      throw err;
    },
  );

/**
 * 删判过的路径 top，是目录的连同其下一起删，不跟随链接（链接删的是链接本身）：从上往下一个目录一个目录地删掉里面的文件，再从下往上删空
 * 目录，每个目录都经 inDir 进，删的途中被换成链接的不跟过去。往一个目录里删之前先试着删它自己：不是因为里面有东西才删不掉的（上级
 * 不可写、是挂载点），里面的一项不动；报 EPERM 的分不清，当成里面有东西。沙箱里的命令按相对路径建得出合起来超过路径长度上限的目录树：里面有哪
 * 一项的路径超过 PATH_BYTES，就把装着它的目录先改名挪到 top 下面，再从那里删；挪过去并不更短的不挪。它下面别人先删掉了的算删成；top
 * 自己不在原处了（连同上级被改名挪走，或整个被别人删掉）报 ENOENT。没删完的，已经删掉、挪动过里面的才在抛的错上带 partial，没带的一项都没动
 */
export async function removeTree(top: string): Promise<void> {
  if (!(await atEntry(top, at => lstat(at)).catch(unknown)).isDirectory()) return atEntry(top, at => unlink(at));
  // 挪到浅处用的名字：这一次删除里不重复，也撞不上原有的，越短越好
  const mark = crypto.randomUUID().slice(0, 8);
  let moved = 0;
  let removed = false;
  let partial = false;
  const touched = () => {
    partial = true;
  };
  try {
    // 一层一层往下，挪到浅处的算下一层
    const levels: Child[][] = [[{ upper: dirname(top), name: entryName(top) }]];
    for (const level of levels) {
      const next: Child[] = [];
      await doEach(level, async own => {
        if (await removeEmpty(own, touched)) {
          removed = level === levels[0];
          return;
        }
        const dir = under(own.upper, own.name);
        await inDir(dir, async at => {
          const entries = await entriesOf(at, unknown);
          const before = PREFIX.length + Buffer.byteLength(dir) + 1;
          const shallow = { upper: top, name: `${mark}${moved}` };
          if (
            entries.some(({ name }) => before + Buffer.byteLength(name) > PATH_BYTES) &&
            Buffer.byteLength(join(top, shallow.name)) < Buffer.byteLength(dir)
          ) {
            moved++;
            await atChild(own, from => atChild(shallow, to => rename(from, to)));
            touched();
            next.push(shallow);
            return;
          }
          const files: Array<string | Buffer> = [];
          for (const entry of entries) {
            if (entry.isDirectory()) next.push({ upper: dir, name: entry.name });
            else files.push(under(at, entry.name));
          }
          await doEach(files, file => unlink(file).then(touched));
        });
      });
      if (next.length > 0) levels.push(next);
    }
    for (const level of levels.slice(1).reverse())
      await doEach(level, own => atChild(own, at => rmdir(at)).then(touched));
    if (!removed) await atEntry(top, at => rmdir(at));
  } catch (err) {
    throw partial ? Object.assign(err as Error, { partial }) : err;
  }
}

/** 逐个做，同时在做的至多 {@link WIDTH} 个，报不在了的算做成；有没做成的就不再往下做，在做的都落定后抛第一个的错 */
async function doEach<T>(items: readonly T[], act: (item: T) => Promise<void>): Promise<void> {
  const failures: unknown[] = [];
  let next = 0;
  const work = async () => {
    while (next < items.length && failures.length === 0)
      await act(items[next++]).catch(err => {
        if (!absent(err)) failures.push(err);
      });
  };
  await Promise.all(Array.from({ length: WIDTH }, work));
  if (failures.length > 0) throw failures[0];
}
