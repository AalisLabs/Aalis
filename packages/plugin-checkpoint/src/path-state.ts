// ════════════════════════════════════════════════════════════
// 一个路径的样子：不存在、目录，或文件的大小与内容的 SHA-256。回合结束时（与回滚完时）记下，回滚（与撤销）前比一遍，判它在这之后
// 被改过没有。
// ════════════════════════════════════════════════════════════

// biome-ignore lint/style/noRestrictedImports: 文件内容的摘要要按流算：Web Crypto 的 digest 只收整块数据，大文件不能整份读进内存
import { createHash } from 'node:crypto';
import { isStorageNotFound, type LocalFiles } from '@aalis/api-storage';

export type PathState = { kind: 'absent' } | { kind: 'directory' } | { kind: 'file'; size: number; sha256: string };

/** 经它读路径：本机文件视图，或存储为一次改动给的只读者 */
export type StateReader = Pick<LocalFiles, 'stat' | 'createReadStream'>;

type Shape = { kind: 'absent' } | { kind: 'directory' } | { kind: 'file'; size: number };

async function shapeOf(files: StateReader, path: string): Promise<Shape> {
  try {
    const stat = await files.stat(path);
    return stat.isDirectory ? { kind: 'directory' } : { kind: 'file', size: stat.size };
  } catch (err) {
    if (isStorageNotFound(err)) return { kind: 'absent' };
    throw err;
  }
}

async function sha256(files: StateReader, path: string): Promise<string> {
  const hash = createHash('sha256');
  for await (const chunk of await files.createReadStream(path)) hash.update(chunk as Uint8Array);
  return hash.digest('hex');
}

/** path 此刻的样子；读不出时抛出 */
export async function stateOf(files: StateReader, path: string): Promise<PathState> {
  const shape = await shapeOf(files, path);
  return shape.kind === 'file' ? { ...shape, sha256: await sha256(files, path) } : shape;
}

/** path 此刻与记下的样子相同：没记下的算不同；种类与大小都相同的文件才算摘要。读不出时抛出 */
export async function unchanged(files: StateReader, path: string, recorded: PathState | undefined): Promise<boolean> {
  if (recorded === undefined) return false;
  const shape = await shapeOf(files, path);
  if (shape.kind !== 'file' || recorded.kind !== 'file') return shape.kind === recorded.kind;
  return shape.size === recorded.size && (await sha256(files, path)) === recorded.sha256;
}
