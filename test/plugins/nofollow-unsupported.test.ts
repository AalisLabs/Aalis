// macOS 15.1 及以前的内核不认 `/.nofollow/<路径>`：根下没有叫 .nofollow 的目录，带这段前缀的调用一律报 ENOENT。这里把 node:fs 与
// node:fs/promises 换成那样的内核：读写本机文件的三个包照不带前缀的路径交，与别的系统一样
import {
  existsSync,
  mkdirSync,
  mkdtempSync,
  readdirSync,
  readFileSync,
  realpathSync,
  rmSync,
  writeFileSync,
} from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { afterAll, beforeAll, describe, expect, it, vi } from 'vitest';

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

const { storage: storageService } = await import('../../packages/api-storage/src/index.js');
const { App } = await import('../../packages/core/src/index.js');
const { ensureDir, linksOn, readRegular } = await import('../../packages/plugin-reach/src/host-dirs.js');
const { default: storageLocal } = await import('../../packages/plugin-storage-local/src/index.js');
const { readWithin } = await import('../../packages/util-content-dirs/src/files.js');
const { provideHostPaths } = await import('../fixtures/host-paths.js');
const { fullCredential } = await import('../fixtures/reach.js');
const { silentLogger } = await import('../helpers/silent-logger.js');

describe.runIf(process.platform === 'darwin')('内核不认 /.nofollow 前缀的 macOS', () => {
  let base: string;
  beforeAll(() => {
    base = realpathSync(mkdtempSync(join(tmpdir(), 'aalis-old-macos-')));
  });
  afterAll(() => rmSync(base, { recursive: true, force: true }));

  it('内容目录里的文件照样读得到', async () => {
    writeFileSync(join(base, 'SKILL.md'), 'name: a');
    expect(await readWithin(base, 'SKILL.md')).toBe('name: a');
  });

  it('触及照样建得出目录、读得到文件与逐级解析', async () => {
    const dir = join(base, 'reach', 'x');
    await ensureDir(dir);
    writeFileSync(join(dir, 'f'), 'f');
    expect(String(await readRegular(join(dir, 'f'), 10))).toBe('f');
    expect(await linksOn(dir, 'darwin')).toEqual({ real: dir, links: [] });
  });

  it('本机文件视图与存储地址照样读、写、列、移动、建目录、删', async () => {
    const app = new App({ logger: silentLogger() });
    const data = join(base, 'data');
    provideHostPaths(app, data);
    await app.plugins.register(storageLocal, {});
    const storage = app.bind({ storage: storageService }).storage.use;
    const files = storage.local(fullCredential());
    const ws = join(base, 'ws');
    mkdirSync(ws);
    await files.mkdir(join(ws, 'd'));
    await files.writeFile(join(ws, 'a.txt'), 'a', { exclusive: true });
    await files.move(join(ws, 'a.txt'), join(ws, 'd', 'b.txt'));
    expect(await files.readFile(join(ws, 'd', 'b.txt'), 'utf-8')).toBe('a');
    expect((await files.stat(join(ws, 'd', 'b.txt'))).size).toBe(1);
    expect((await files.list(join(ws, 'd'))).map(entry => entry.name)).toEqual(['b.txt']);
    await files.delete(join(ws, 'd', 'b.txt'));
    await files.rmdir(join(ws, 'd'));
    expect(readdirSync(ws)).toEqual([]);
    await storage.writeFile('data:/x/y.txt', 'y');
    expect(readFileSync(await storage.resolveLocalPath('data:/x/y.txt'), 'utf-8')).toBe('y');
    const x = await storage.resolveLocalPath('data:/x');
    await storage.delete('data:/x');
    expect(existsSync(x)).toBe(false);
    await app.stop();
  });
});
