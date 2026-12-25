import { mkdirSync, symlinkSync, writeFileSync } from 'node:fs';
import { basename, join } from 'node:path';
import { afterEach, beforeEach, expect, it, vi } from 'vitest';
import { listDirs } from '../../packages/plugin-session-server/src/dirs.js';
import { listFiles, listFolders } from '../../packages/util-node-content-dirs/src/files.js';
import { removeTemp, tempDir } from '../fixtures/skill-dirs.js';
import { onPlatform } from '../helpers/on-platform.js';

// Windows 上带类型列目录时，带重分析点的一律报成链接：同步盘的根文件夹（主目录下的 OneDrive）自己就是，逐个查属性才认得出是什么。
// 列文件夹、列文件的几处都照它本来是什么算，真的链接照旧不跟

vi.mock('node:fs/promises', async importOriginal => {
  const fs = await importOriginal<typeof import('node:fs/promises')>();
  const readdir = async (at: string, options?: { withFileTypes?: boolean }) => {
    const found = await fs.readdir(at, options as { withFileTypes: true });
    const linked = { isDirectory: () => false, isFile: () => false, isSymbolicLink: () => true };
    if (process.platform === 'win32' && options?.withFileTypes) for (const entry of found) Object.assign(entry, linked);
    return found;
  };
  // 查不到属性的（没有权限的联接）：不收它，别的照列
  const lstat = async (at: string) => {
    if (process.platform === 'win32' && basename(at) === 'shut')
      throw Object.assign(new Error('EPERM'), { code: 'EPERM' });
    return fs.lstat(at);
  };
  return { ...fs, readdir, lstat };
});

const temps: string[] = [];
let base: string;
beforeEach(() => {
  base = tempDir('zz-synced-');
  temps.push(base);
  mkdirSync(join(base, 'a', 'sub'), { recursive: true });
  writeFileSync(join(base, 'a', 'SKILL.md'), '');
  writeFileSync(join(base, 'a', 'sub', 'x.txt'), '');
  for (const name of ['link', 'shut']) symlinkSync(join(base, 'a'), join(base, name));
  for (const name of ['link.md', 'shut']) symlinkSync(join(base, 'a', 'SKILL.md'), join(base, 'a', name));
});
afterEach(() => removeTemp(temps));

it('项目里的技能与工具：文件夹与它里面的文件照列', async () => {
  expect(await onPlatform('win32', () => listFolders(base))).toEqual([join(base, 'a')]);
  expect(await onPlatform('win32', () => listFiles(join(base, 'a')))).toEqual(['SKILL.md', 'sub/x.txt']);
});

it('选文件夹的界面：子文件夹照列', async () => {
  expect((await onPlatform('win32', () => listDirs({ path: base }))).dirs).toEqual(['a']);
});
