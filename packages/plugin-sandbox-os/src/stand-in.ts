// ============================================================
// stand-in.ts — 盖住的文件换上的替身
//
// 沙箱里读不到它，属性照旧看得到：替身是空洞文件，大小、改动时间与执行位照原来的，读写都没有权限。git 靠这几样认得出它没变，
// 不看内容；读得到内容时，git 会把替身的内容当成改动暂存进去。
// ============================================================

// biome-ignore lint/style/noRestrictedImports: 只取类型
import type { BigIntStats } from 'node:fs';
// biome-ignore lint/style/noRestrictedImports: 替身在系统临时目录下本插件自己的目录里，不在存储根里
import { lstat, open, rename } from 'node:fs/promises';
import { join } from 'node:path';
import { inPool } from './pool.js';

/** 同时建的至多这么多个 */
const WIDTH = 8;

/** 替身的文件名：执行位、大小、改动时间（秒），这几样相同的共用一个 */
export const standInOf = ({ mode, size, mtime }: Pick<BigIntStats, 'mode' | 'size'> & { mtime: Date }): string =>
  [(mode & 0o111n).toString(8), size, Math.floor(mtime.getTime() / 1000)].join('_');

/** 把 dir 里还没有的替身建出来 */
export async function makeStandIns(dir: string, names: Iterable<string>): Promise<void> {
  await inPool([...new Set(names)], WIDTH, async name => {
    const path = join(dir, name);
    if (await lstat(path).catch(() => undefined)) return;
    const [mode, size, mtime] = name.split('_');
    // 建好了再放到原处：几条命令同时起时，别的不会绑上做到一半的
    const staged = `${path}.${crypto.randomUUID()}`;
    const file = await open(staged, 'wx', 0o600);
    try {
      // 大小、时间离奇到照不出来的不照（命令用一个空洞文件就造得出）：做不出替身，之后的命令就都起不来
      await file.truncate(Number(size)).catch(() => {});
      await file.utimes(Number(mtime), Number(mtime)).catch(() => {});
      await file.chmod(Number.parseInt(mode, 8));
    } finally {
      await file.close();
    }
    await rename(staged, path);
  });
}
