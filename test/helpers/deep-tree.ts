import { mkdirSync, renameSync } from 'node:fs';
import { join } from 'node:path';

/** 每段这么多层：一段的路径在各系统的上限以内 */
const LEVELS = 20;

/**
 * 在 dir 下摆一条逐级都叫 segment 的目录，合起来超过这个系统的路径长度上限（macOS 1024 字节，Linux 4096）：分段建，从最深的一段起
 * 接到上一段下面。fill 往最深的目录里放东西。按整条路径递归删不掉这样的树，收尾用系统的 rm，它逐层进去删
 */
export function deepTree(dir: string, segment: string, fill: (deepest: string) => void): void {
  const limit = process.platform === 'linux' ? 4096 : 1024;
  const top = join(dir, segment);
  const below = join(dir, 'below');
  for (let bytes = 0; bytes <= limit; bytes += LEVELS * (Buffer.byteLength(segment) + 1)) {
    if (bytes > 0) renameSync(top, below);
    const deepest = join(dir, ...new Array<string>(LEVELS).fill(segment));
    mkdirSync(deepest, { recursive: true });
    if (bytes > 0) renameSync(below, join(deepest, segment));
    else fill(deepest);
  }
}
