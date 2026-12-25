// macOS 15.1 及以前的内核不认 `/.nofollow/<路径>`：根下没有叫 .nofollow 的目录，带这段前缀的调用一律报 ENOENT。这里把 node:fs 与
// node:fs/promises 换成那样的内核：照不带前缀的路径交，与别的系统一样
import { existsSync, mkdirSync, mkdtempSync, realpathSync, rmSync } from 'node:fs';
import { readdir, readFile, writeFile } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { describe, expect, it, vi } from 'vitest';

const old = vi.hoisted(() => {
  const refusal = (args: unknown[]) => {
    const path = args.find(arg => typeof arg === 'string' && /^\/\.nofollow(\/|$)/.test(arg));
    return path === undefined
      ? undefined
      : Object.assign(new Error(`ENOENT: no such file or directory, '${path}'`), { code: 'ENOENT' });
  };
  type Call = (...args: unknown[]) => unknown;
  /** 模块里的各个函数按 refuse 处理带前缀的调用，别的照旧；类与常量原样 */
  const kernel = <M extends object>(fs: M, refuse: (name: string, err: Error, args: unknown[]) => unknown): M =>
    Object.fromEntries(
      Object.entries(fs).map(([name, value]) => {
        if (typeof value !== 'function' || /^[A-Z]/.test(name)) return [name, value];
        return [
          name,
          (...args: unknown[]) => {
            const err = refusal(args);
            return err ? refuse(name, err, args) : (value as Call)(...args);
          },
        ];
      }),
    ) as M;
  return { kernel };
});
vi.mock('node:fs', async importOriginal =>
  old.kernel(await importOriginal<typeof import('node:fs')>(), (name, err, args) => {
    if (name === 'existsSync') return false;
    if ((args[1] as { throwIfNoEntry?: boolean } | undefined)?.throwIfNoEntry === false) return undefined;
    throw err;
  }),
);
vi.mock('node:fs/promises', async importOriginal =>
  old.kernel(await importOriginal<typeof import('node:fs/promises')>(), (_name, err) => Promise.reject(err)),
);

const { atEntry, inDir, removeTree } = await import('../../packages/util-node-nofollow/src/index.js');

describe.runIf(process.platform === 'darwin')('内核不认 /.nofollow 前缀的 macOS', () => {
  it('照不带前缀的路径交：写、列、读、删都做得成', async () => {
    const base = realpathSync(mkdtempSync(join(tmpdir(), 'aalis-old-macos-')));
    try {
      const dir = join(base, 'd');
      mkdirSync(dir);
      await atEntry(join(dir, 'f'), at => writeFile(at, 'f'));
      expect(await inDir(dir, at => readdir(at))).toEqual(['f']);
      expect(await atEntry(join(dir, 'f'), at => readFile(at, 'utf8'))).toBe('f');
      await removeTree(dir);
      expect(existsSync(dir)).toBe(false);
    } finally {
      rmSync(base, { recursive: true, force: true });
    }
  });
});
