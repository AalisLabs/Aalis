import { realpathSync } from 'node:fs';
import type * as Fs from 'node:fs/promises';
import { basename, dirname, join } from 'node:path';
import { setTimeout as sleep } from 'node:timers/promises';
import { expect } from 'vitest';

// 一块盘的替身：真目录 dir 里的那一片。断开了的，落在它里面的系统调用停住，接回来才往下走。用它的用例把 node:fs/promises 换成 withDisk
// 交回的：
//   vi.mock('node:fs/promises', async original => (await import('../fixtures/disks.js')).withDisk(await original()));

export const disk = {
  dir: '',
  /** 断开了 */
  silent: false,
  /** 停着的几次各等的 */
  back: Promise.resolve(),
  release() {},
  /** 此刻停着的几次，与断开以来同时停过的最多几次 */
  stuck: 0,
  most: 0,
};

/** 刚看过的各级过了不再看的那一阵之后，盘断开，直到 mend */
export async function cut(): Promise<void> {
  await sleep(150);
  Object.assign(disk, { silent: true, most: disk.stuck });
  disk.back = new Promise<void>(resolve => {
    disk.release = resolve;
  });
}

/** 接回来，等停着的都往下走了、断开时得出的结论也过去了 */
export async function mend(): Promise<void> {
  const wasCut = disk.silent;
  disk.silent = false;
  disk.release();
  await expect.poll(() => disk.stuck).toBe(0);
  if (wasCut) await sleep(150);
}

const real = (path: string): string => {
  try {
    return realpathSync(path);
  } catch {
    return dirname(path) === path ? path : join(real(dirname(path)), basename(path));
  }
};

export function withDisk(fs: typeof Fs): typeof Fs {
  /** own：作用在链接本身的，按链接自己在哪算 */
  const wrap = (name: string, own = false) => {
    const call = (fs as unknown as Record<string, (path: string, ...rest: unknown[]) => Promise<unknown>>)[name];
    return async (path: string, ...rest: unknown[]) => {
      const plain = path.replace(/^\/\.nofollow(?=\/)/, '');
      const at = own ? join(real(dirname(plain)), basename(plain)) : real(plain);
      if (disk.silent && `${at}/`.startsWith(`${disk.dir}/`)) {
        disk.most = Math.max(disk.most, ++disk.stuck);
        await disk.back;
        disk.stuck--;
      }
      return call(path, ...rest);
    };
  };
  return {
    ...fs,
    ...Object.fromEntries(['stat', 'statfs', 'realpath', 'open', 'readdir', 'access'].map(name => [name, wrap(name)])),
    ...Object.fromEntries(['lstat', 'readlink'].map(name => [name, wrap(name, true)])),
  } as typeof Fs;
}
