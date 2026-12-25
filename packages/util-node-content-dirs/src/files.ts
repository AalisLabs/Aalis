// 直接碰本机文件的几样：列真实子目录、按真实路径限在根内读、递归监听、快照、限在根内删与挪，以及按工作区列表取各项目里的目录

// biome-ignore lint/style/noRestrictedImports: 内容目录在插件包里与项目里，不在存储根里；监听要递归，存储的监听只认存储地址
import { watch } from 'node:fs';
// biome-ignore lint/style/noRestrictedImports: 列、读、取真实路径、删与挪的内容目录在插件包里与项目里，不在存储根里
import { lstat, realpath, rename, stat } from 'node:fs/promises';
import { basename, dirname, isAbsolute, join, relative, sep } from 'node:path';
import { buffer } from 'node:stream/consumers';
import { atEntry, entriesOf, inDir, openToRead, removeTree } from '@aalis/util-node-nofollow';
import { diskAnswers } from './disk.js';

/** 错误码是 ENOENT（不存在）的错误 */
export function isNotFound(err: unknown): boolean {
  return (err as { code?: unknown } | null)?.code === 'ENOENT';
}

/** path 是 root 本身或在它下面（两者都是规整后的绝对路径） */
function inside(root: string, path: string): boolean {
  const rel = relative(root, path);
  return rel === '' || (rel !== '..' && !rel.startsWith(`..${sep}`) && !isAbsolute(rel));
}

/** 查不到属性的一项不收，别的照列 */
const skip = async () => undefined;

/** 目录下的真实子目录（不收符号链接与点开头的），交回真实路径，按名字的码元序；目录不存在时为空，别的读错抛出 */
export async function listFolders(dir: string): Promise<string[]> {
  await diskAnswers(dir);
  let base: string;
  try {
    base = await realpath(dir);
  } catch (err) {
    if (isNotFound(err)) return [];
    throw err;
  }
  return (await entriesOf(base, skip))
    .flatMap(entry =>
      typeof entry.name === 'string' && entry.isDirectory() && !entry.name.startsWith('.') ? [entry.name] : [],
    )
    .sort()
    .map(name => join(base, name));
}

/**
 * 文件夹下的全部文件（递归，不跟随符号链接，dir 自己与它的上级换成了链接的同样不跟），相对路径用 `/` 分段，按码元序；读不出的
 * 目录跳过
 */
export async function listFiles(dir: string): Promise<string[]> {
  const out: string[] = [];
  const walk = async (at: string, prefix: string): Promise<void> => {
    for (const entry of await inDir(at, real => entriesOf(real, skip)).catch(() => [])) {
      // 名字不是 UTF-8 的写不成路径
      if (typeof entry.name !== 'string') continue;
      const rel = prefix + entry.name;
      if (entry.isDirectory()) await walk(join(at, entry.name), `${rel}/`);
      else if (entry.isFile()) out.push(rel);
    }
  };
  await walk(dir, '');
  return out.sort();
}

/**
 * 校验相对路径，交回规整后的写法（`/` 分段）：不能为空、不能是绝对路径（含盘符），不能有空段、`.` 与 `..` 段
 */
export function checkRelPath(rel: string): string {
  return checkExactRelPath(rel.trim().replace(/\\/g, '/'));
}

/** 清单上的文件名须原样使用，反斜杠不能当路径分隔符。 */
export function checkExactRelPath(rel: string): string {
  if (!rel) throw new Error('相对路径不能为空');
  if (rel.includes('\\') || rel.includes('\0')) throw new Error('相对路径不能含反斜杠或空字符');
  if (rel.startsWith('/') || /^[a-zA-Z]:/.test(rel)) throw new Error(`要给相对路径：${rel}`);
  for (const segment of rel.split('/')) {
    if (segment === '' || segment === '.' || segment === '..')
      throw new Error(`相对路径含非法段「${segment}」：${rel}`);
  }
  return rel;
}

/**
 * 读根下一个文件的文本（UTF-8）。root 要是 {@link listFolders} 交回的写法，不再取真实路径（理由见 {@link checkWithin}）。rel 原样
 * 接在后面，取真实路径，落在根之外的（写着 `..` 的、经符号链接指出去的、根自己换成了链接的）抛错；
 * 按判过的真实路径不跟随链接（util-node-nofollow 与 O_NOFOLLOW）、以不阻塞的方式打开，按打开的句柄核是普通文件、核大小，再从
 * 这个句柄读：判过之后换成链接的报错、不读链接指到的；换进来的命名管道、设备打开不挂住，报不是普通文件。给了 maxBytes 的超过
 * 时抛错。不存在时抛带 ENOENT 的错误
 */
export async function readWithin(root: string, rel: string, maxBytes?: number): Promise<string> {
  const real = await realpath(join(root, rel));
  if (!inside(root, real)) throw new Error(`${rel} 落在 ${root} 之外`);
  const file = await openToRead(real);
  try {
    const s = await file.stat();
    if (!s.isFile()) throw new Error(`${rel} 不是普通文件（命名管道、设备等），不读`);
    const checkSize = (size: number) => {
      if (maxBytes !== undefined && size > maxBytes) throw new Error(`${rel} 超出大小上限 ${size}B > ${maxBytes}B`);
    };
    checkSize(s.size);
    // end 是包含在内的字节下标。多读一个字节即可区别恰好到上限和超限，文件增长时也不整份读入。
    const end = maxBytes === undefined ? undefined : Math.min(Math.floor(maxBytes), Number.MAX_SAFE_INTEGER);
    const bytes = await buffer(file.createReadStream({ end, autoClose: false }));
    checkSize(bytes.length);
    return bytes.toString();
  } finally {
    await file.close();
  }
}

/** 经存储的本机文件视图看要删的那一项本身：是链接时不跟随，上级照常跟随 */
export async function itemAt<T>(
  view: { stat(path: string): Promise<{ path: string }>; lstat(path: string): Promise<T> },
  path: string,
): Promise<T> {
  return view.lstat(join((await view.stat(dirname(path))).path, basename(path)));
}

/**
 * 递归监听目录，变动静下 300 毫秒才调一次 onChange；监听出错时关掉并交给 onError，之后不再调。挂不上时抛错，Linux 上目录不存在、监听数
 * 用完时不一定抛，只是没有事件；目录删掉、挪走之后那里又建了的，也不一定有事件。交回关掉监听
 */
export function watchDir(dir: string, onChange: () => void, onError: (err: unknown) => void): () => void {
  let timer: ReturnType<typeof setTimeout> | undefined;
  const watcher = watch(dir, { recursive: true }, () => {
    clearTimeout(timer);
    timer = setTimeout(onChange, 300);
  });
  const close = () => {
    clearTimeout(timer);
    watcher.close();
  };
  watcher.on('error', err => {
    close();
    onError(err);
  });
  return close;
}

/**
 * 目录此刻的样子，给调用方比对：各真实子目录名，与其下 file 的修改时间、大小，看不了的记错误码。includeFiles 开启时还比对附属文件名。
 * 目录不存在时为空串，列不出来的抛出
 */
export async function snapshot(dir: string, file: string, includeFiles = false): Promise<string> {
  const parts = await Promise.all(
    (await listFolders(dir)).map(async folder => {
      const s = await stat(join(folder, file)).catch((err: NodeJS.ErrnoException) => err);
      if (s instanceof Error) return `${basename(folder)}\0${s.code}`;
      const files = includeFiles ? JSON.stringify(await listFiles(folder)) : '';
      return `${basename(folder)}\0${s.mtimeMs}\0${s.size}\0${files}`;
    }),
  );
  return parts.join('\n');
}

/**
 * dir 要是 {@link listFolders} 交回的写法（真实路径）、此刻是真实目录（不是符号链接）、在根的真实路径之下且不是根本身，不然抛错。dir 不再取
 * 真实路径：它或它的上级在列过之后换成了链接的，取到的是链接指到的地方
 */
async function checkWithin(root: string, dir: string): Promise<void> {
  const base = await realpath(root);
  if (dir === base || !inside(base, dir)) throw new Error(`${dir} 不在 ${base} 之下`);
  const own = await atEntry(dir, at => lstat(at));
  if (own.isSymbolicLink()) throw new Error(`${dir} 是符号链接`);
  if (!own.isDirectory()) throw new Error(`${dir} 不是目录`);
}

/** 删掉根下的一个文件夹连同其下（要求同 {@link moveWithin}）。删到一半失败的，已经删掉的回不来，报错里写明 */
export async function removeWithin(root: string, dir: string): Promise<void> {
  await checkWithin(root, dir);
  await removeTree(dir).catch(err => {
    if (!err.partial) throw err;
    throw new Error(`${dir} 没有删完，里面的可能已经删掉一部分：${err.message}`, { cause: err });
  });
}

/**
 * 把根下的一个文件夹连同其下挪到另一个根下、文件夹名不变：dir 是 {@link listFolders} 交回的写法，要是真实目录（不是符号链接）、在根的
 * 真实路径之下且不是根本身，另一个根下已经有这个名字的不挪。两处不在同一个卷上时 rename 的 EXDEV 原样抛出
 */
export async function moveWithin(root: string, dir: string, toRoot: string): Promise<void> {
  await checkWithin(root, dir);
  const to = join(await realpath(toRoot), basename(dir));
  const taken = await lstat(to).then(
    () => true,
    (err: unknown) => {
      if (isNotFound(err)) return false;
      throw err;
    },
  );
  if (taken) throw new Error(`${toRoot} 下已经有 ${basename(dir)}`);
  await atEntry(dir, from => atEntry(to, at => rename(from, at)));
}

/** 各项目工作区（带目录的工作区）里的 `.aalis/<sub>`，场所键是 `workspace:<id>` */
export function projectDirs(
  workspaces: readonly { readonly id: string; readonly root?: string }[],
  sub: string,
): { dir: string; place: string }[] {
  return workspaces.flatMap(({ id, root }) =>
    root === undefined ? [] : [{ dir: join(root, '.aalis', sub), place: `workspace:${id}` }],
  );
}
