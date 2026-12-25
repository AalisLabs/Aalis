// 直接碰本机文件的几样：列真实子目录、按真实路径限在根内读、递归监听、快照、限在根内删与挪，以及按工作区列表取各项目里的目录

// biome-ignore lint/style/noRestrictedImports: 内容目录在插件包里与项目里，不在存储根里；监听要递归，存储的监听只认存储地址
import { constants, existsSync, watch } from 'node:fs';
// biome-ignore lint/style/noRestrictedImports: 列、读、取真实路径、删与挪的内容目录在插件包里与项目里，不在存储根里
import { lstat, open, readdir, realpath, rename, rm, stat } from 'node:fs/promises';
import { basename, dirname, isAbsolute, join, relative, sep } from 'node:path';
import { buffer } from 'node:stream/consumers';
import { CST, Lexer, Parser, parseDocument } from 'yaml';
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
  return (await readdir(base, { withFileTypes: true }))
    .filter(entry => entry.isDirectory() && !entry.name.startsWith('.'))
    .map(entry => entry.name)
    .sort()
    .map(name => join(base, name));
}

/** 文件夹下的全部文件（递归，不跟随符号链接），相对路径用 `/` 分段，按码元序；读不出的子目录跳过 */
export async function listFiles(dir: string): Promise<string[]> {
  const out: string[] = [];
  const walk = async (at: string, prefix: string): Promise<void> => {
    const entries = await readdir(at, { withFileTypes: true }).catch(() => []);
    for (const entry of entries) {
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
 * macOS 内核认 `/.nofollow/<路径>`：解析时路径上任何一级是符号链接就报 ELOOP。别的系统，与内核不认它的 macOS（15.1 及以前，带上
 * 它一律报不存在，载入时探一次）上只靠 O_NOFOLLOW 不跟随最后一段
 */
const NOFOLLOW = process.platform === 'darwin' && existsSync('/.nofollow/') ? '/.nofollow' : '';
const noFollow = (path: string) => `${NOFOLLOW}${path}`;

/**
 * 读根下一个文件的文本（UTF-8）：相对路径先校验，取真实路径，落在根的真实路径之外的（经符号链接指出去的）抛错；
 * 按判过的真实路径不跟随链接（{@link noFollow} 与 O_NOFOLLOW）、以不阻塞的方式打开，按打开的句柄核是普通文件、核大小，再从
 * 这个句柄读：判过之后换成链接的报错、不读链接指到的；换进来的命名管道、设备打开不挂住，报不是普通文件。给了 maxBytes 的超过
 * 时抛错。不存在时抛带 ENOENT 的错误
 */
export async function readWithin(root: string, rel: string, maxBytes?: number): Promise<string> {
  const base = await realpath(root);
  const real = await realpath(join(base, checkRelPath(rel)));
  if (!inside(base, real)) throw new Error(`${rel} 落在 ${base} 之外`);
  const file = await open(noFollow(real), constants.O_RDONLY | constants.O_NONBLOCK | constants.O_NOFOLLOW);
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

/** 目录此刻是哪一个：删掉、挪走之后又建的是另一个（编号会重用，带上建立时间）；没有的为空串，别的看不了的抛出 */
export async function identityOf(dir: string): Promise<string> {
  await diskAnswers(dir);
  const s = await stat(dir).catch(err => {
    if (!isNotFound(err)) throw err;
  });
  return s ? `${s.dev} ${s.ino} ${s.birthtimeMs}` : '';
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
 * 文件里交给 YAML 解析的一段至多多少个字符。解析的耗时随键数平方涨，又占着整个进程：200 KB 的要几十秒，这么长的至多零点几秒，一个目录
 * 里放了很多份时，每份之间让得出事件循环。项目里的文件可能是别人写的，解析之前先拦
 */
export const MAX_YAML_CHARS = 8192;
/** YAML 里一层套一层至多这么深：耗时随层数乘着涨 */
const MAX_DEPTH = 32;

/**
 * 解析别人写的 YAML（长短由调用方先按 {@link MAX_YAML_CHARS} 拦）；写坏的抛错。只收映射、列表与单个值，嵌套至多 {@link MAX_DEPTH} 层：
 * 引用叠着引用的，几百个字符展开就是几分钟。边分词边看，碰到不收的就停，不等整份读完
 */
export function parseYaml(text: string): unknown {
  const parser = new Parser();
  /** 隔着空格连写的 -、? 与 : 有几个。写在行内的列表与映射里时不算层，分词照样是一个套一个 */
  let row = 0;
  for (const token of new Lexer().lex(text)) {
    const type = CST.tokenType(token) ?? '';
    if (['anchor', 'alias', 'tag', 'directive-line'].includes(type))
      throw new Error('不收锚点、引用、标签与 % 指令：值以 &、*、!、% 开头的要用引号包起来');
    if (['seq-item-ind', 'explicit-key-ind', 'map-value-ind'].includes(type)) row++;
    else if (type !== 'space') row = 0;
    Array.from(parser.next(token));
    // 最外面的一层是文档本身
    if (row > MAX_DEPTH || parser.stack.length > MAX_DEPTH + 1) throw new Error(`嵌套超过 ${MAX_DEPTH} 层`);
  }
  // 拿映射当键的照收，不另发告警。报错的位置自己写，只写第一条的：yaml 写时（prettyErrors）把每一条所在的整行各整理一遍，一行里错误
  // 多、单独的回车也多时，8 千个字符要几十秒
  const doc = parseDocument(text, { logLevel: 'error', prettyErrors: false });
  const [error] = doc.errors;
  if (!error) return doc.toJS();
  // 引号、括号没收尾的报在全文末尾，算在最后一行有字的上
  const at = Math.min(error.pos[0], text.trimEnd().length);
  const before = text.slice(0, at).split('\n');
  const col = before[before.length - 1].length;
  const [line] = text.slice(at - Math.min(col, 40), at + 40).split('\n', 1);
  throw new Error(`${error.message} at line ${before.length}, column ${col + 1}: ${line.trimEnd()}`);
}

/**
 * 拆开带 frontmatter 的文本（如 SKILL.md）：第一行是 `---`、往下另有顶格一行 `---` 时，交回两行之间的原文、含分隔线的文件头与正文（去掉开头的
 * 空行）；没有 frontmatter、两行之间超过 {@link MAX_YAML_CHARS} 时为 undefined
 */
export function splitFrontmatter(text: string): { head: string; header: string; body: string } | undefined {
  const lines = text.split(/(?<=\n)/);
  if (lines[0].trim() !== '---') return undefined;
  const end = lines.findIndex((line, i) => i > 0 && line.trimEnd() === '---');
  if (end < 0) return undefined;
  const head = lines.slice(1, end).join('');
  if (head.length > MAX_YAML_CHARS) return undefined;
  return {
    head,
    header: lines[0] + head + lines[end].replace(/\n$/, ''),
    body: lines
      .slice(end + 1)
      .join('')
      .replace(/\r\n/g, '\n')
      .replace(/^\n+/, ''),
  };
}

/** 根下的一个文件夹的真实路径：它要是真实目录（不是符号链接）、真实路径在根的真实路径之下且不是根本身，不然抛错 */
async function folderWithin(root: string, dir: string): Promise<string> {
  const base = await realpath(root);
  if ((await lstat(dir)).isSymbolicLink()) throw new Error(`${dir} 是符号链接`);
  const real = await realpath(dir);
  if (real === base || !inside(base, real)) throw new Error(`${dir} 不在 ${base} 之下`);
  return real;
}

/** 删掉根下的一个文件夹连同其下（要求同 {@link moveWithin}） */
export async function removeWithin(root: string, dir: string): Promise<void> {
  await rm(await folderWithin(root, dir), { recursive: true });
}

/**
 * 把根下的一个文件夹连同其下挪到另一个根下、文件夹名不变：它要是真实目录（不是符号链接）、真实路径在根的真实路径之下且不是根
 * 本身，另一个根下已经有这个名字的不挪。两处不在同一个卷上时 rename 的 EXDEV 原样抛出
 */
export async function moveWithin(root: string, dir: string, toRoot: string): Promise<void> {
  const real = await folderWithin(root, dir);
  const to = join(toRoot, basename(real));
  const taken = await lstat(to).then(
    () => true,
    (err: unknown) => {
      if (isNotFound(err)) return false;
      throw err;
    },
  );
  if (taken) throw new Error(`${toRoot} 下已经有 ${basename(real)}`);
  await rename(real, to);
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
