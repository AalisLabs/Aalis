import { Buffer } from 'node:buffer';
import { existsSync, mkdirSync, readFileSync, rmSync, writeFileSync } from 'node:fs';
import { dirname } from 'node:path';
import type { PackageManagerDeps } from '../../packages/plugin-package-manager/src/index.js';

/** 包管理读写文件用的那几个 node:fs/promises 函数 */
export type ProjectFs = PackageManagerDeps['fs'];

/** 带错误码的文件错误，message 的写法同 Node：错误码在最前 */
export function fsError(code: string, path = ''): Error {
  return Object.assign(new Error(`${code}: ${path}`), { code });
}

/** 一张文件表：绝对路径 → 文本。内存里的就是 Map */
export interface FileTable {
  get(path: string): string | undefined;
  has(path: string): boolean;
  set(path: string, text: string): unknown;
  delete(path: string): boolean;
}

/** 内存里的文件：内容在 files 里（绝对路径 → 文本），权限位都是 644；没有这个文件与独占创建撞上已有的，错误码同真的 */
export function memoryFs(files: FileTable): ProjectFs {
  const read = (path: string) => {
    const text = files.get(path);
    if (text === undefined) throw fsError('ENOENT', path);
    return text;
  };
  const create = (path: string, text: string) => {
    if (files.has(path)) throw fsError('EEXIST', path);
    files.set(path, text);
  };
  return {
    access: async (path: string) => void read(path),
    chmod: async (path: string) => void read(path),
    copyFile: async (from: string, to: string) => void files.set(to, read(from)),
    link: async (from: string, to: string) => create(to, read(from)),
    readFile: async (path: string) => Buffer.from(read(path)),
    readlink: async (path: string) => read(path),
    realpath: async (path: string) => {
      read(path);
      return path;
    },
    rename: async (from: string, to: string) => {
      files.set(to, read(from));
      files.delete(from);
    },
    rm: async (path: string) => void files.delete(path),
    stat: async (path: string) => {
      read(path);
      return { mode: 0o100644 };
    },
    writeFile: async (path: string, content: string | Uint8Array, { flag }: { flag?: string } = {}) => {
      const text = Buffer.from(content as Uint8Array).toString();
      if (flag === 'wx') create(path, text);
      else files.set(path, text);
    },
  } as unknown as ProjectFs;
}

/** 真文件当文件表用：生产接线读写的是真文件系统 */
export const diskFiles: FileTable = {
  get: path => (existsSync(path) ? readFileSync(path, 'utf8') : undefined),
  has: path => existsSync(path),
  set: (path, text) => {
    mkdirSync(dirname(path), { recursive: true });
    writeFileSync(path, text);
  },
  delete: path => {
    const had = existsSync(path);
    rmSync(path, { force: true });
    return had;
  },
};
