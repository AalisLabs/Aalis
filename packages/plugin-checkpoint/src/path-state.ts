// ════════════════════════════════════════════════════════════
// 磁盘上的一个路径：那里此刻有什么，与它的样子。回合结束时（与回滚完时）记下样子，回滚（与撤销）前比一遍，判它在这之后被改过没有。
// ════════════════════════════════════════════════════════════

// biome-ignore lint/style/noRestrictedImports: 文件内容的摘要要按流算：Web Crypto 的 digest 只收整块数据，大文件不能整份读进内存
import { createHash } from 'node:crypto';
import { basename, dirname, join, sep } from 'node:path';
import { isStorageNotFound, type LocalFiles, type LocalItem, type MutationReader } from '@aalis/api-storage';

export type Kind = 'file' | 'directory' | 'symlink';

/** 一个路径的样子：不存在、目录的权限位、符号链接的目标，或文件的大小、权限位与内容的 SHA-256 */
export type PathState =
  | { kind: 'absent' }
  | { kind: 'directory'; mode: number }
  | { kind: 'symlink'; target: string }
  | { kind: 'file'; size: number; mode: number; sha256: string };

export const kindOf = ({ isDirectory, link }: LocalItem): Kind =>
  isDirectory ? 'directory' : link === undefined ? 'file' : 'symlink';

/** path 就是 dir，或在它下面（`d` 不含 `dx`） */
export const isInside = (dir: string, path: string): boolean =>
  path.startsWith(dir) && (path.length === dir.length || dir.endsWith(sep) || path[dir.length] === sep);

/** path 那里此刻有的，没有的为 undefined（上级里有链接的也是，见 {@link LocalFiles.lstat}）；读不出时抛出 */
export async function look(files: Pick<LocalFiles, 'lstat'>, path: string): Promise<LocalItem | undefined> {
  try {
    return await files.lstat(path);
  } catch (err) {
    if (isStorageNotFound(err)) return undefined;
    throw err;
  }
}

/** path 在盘上此刻的写法，see 看一处；那里没有、看不了的，从最近的看得到的一级上级算 */
export async function onDisk(path: string, see: (at: string) => Promise<LocalItem | undefined>): Promise<string> {
  const there = await see(path).catch(() => undefined);
  if (there || dirname(path) === path) return there?.path ?? path;
  return join(await onDisk(dirname(path), see), basename(path));
}

/** 前后两次看到的是同一样，没改过。目录的大小与修改时间随里面的变，不比 */
export const isSame = (was: LocalItem | undefined, now: LocalItem | undefined): boolean =>
  was?.id === now?.id &&
  was?.mode === now?.mode &&
  (now === undefined || now.isDirectory || (was!.size === now.size && was!.mtime === now.mtime));

async function sha256(files: MutationReader, path: string): Promise<string> {
  const hash = createHash('sha256');
  for await (const chunk of await files.createReadStream(path)) hash.update(chunk as Uint8Array);
  return hash.digest('hex');
}

/** path 此刻（那里有的是 item）的样子；读不出时抛出 */
export async function stateOf(files: MutationReader, path: string, item: LocalItem | undefined): Promise<PathState> {
  if (!item) return { kind: 'absent' };
  if (item.link !== undefined) return { kind: 'symlink', target: item.link };
  if (item.isDirectory) return { kind: 'directory', mode: item.mode };
  return { kind: 'file', size: item.size, mode: item.mode, sha256: await sha256(files, path) };
}

/** path 此刻（那里有的是 item）与记下的样子相同：没记下的算不同，权限位不比；大小相同的文件才算摘要。读不出时抛出 */
export async function unchanged(
  files: MutationReader,
  path: string,
  item: LocalItem | undefined,
  recorded: PathState | undefined,
): Promise<boolean> {
  if (recorded?.kind !== (item ? kindOf(item) : 'absent')) return false;
  if (recorded.kind === 'symlink') return recorded.target === item!.link;
  return recorded.kind !== 'file' || (recorded.size === item!.size && recorded.sha256 === (await sha256(files, path)));
}
