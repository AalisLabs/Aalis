import { afterEach, describe, expect, it, vi } from 'vitest';
import type { PathRule } from '../../packages/api-reach/src/index.js';
import { silentLogger } from '../helpers/silent-logger.js';

// ════════════════════════════════════════════════════════════
// Windows 的路径写法下，受保护的链接指到哪。路径照 Windows 的 node:path 算，盘是内存里的一份
// ════════════════════════════════════════════════════════════

/**
 * entries 的键是真实路径：目录是里面各项的名字，文件是 null，链接是指向的写法。names 是一处的另一个写法（短文件名、subst 出来的盘符）换成
 * 真实路径
 */
const disk = vi.hoisted(() => {
  const entries: Record<string, readonly string[] | string | null> = {};
  const names: Record<string, string> = {};
  const realOf = (path: string) => {
    const name = Object.keys(names).find(each => path === each || path.startsWith(`${each}\\`));
    return name === undefined ? path : (names[name] + path.slice(name.length)).replace(/\\$/, '');
  };
  const at = async (path: string) => {
    const entry = entries[realOf(path)];
    if (entry === undefined) throw Object.assign(new Error(`没有 ${path}`), { code: 'ENOENT' });
    return entry;
  };
  const lstat = async (path: string) => {
    const entry = await at(path);
    return {
      isDirectory: () => Array.isArray(entry),
      isFile: () => entry === null,
      isSymbolicLink: () => typeof entry === 'string',
    };
  };
  const realpath = async (path: string) => {
    await at(path);
    return realOf(path);
  };
  const list = async (dir: string) => {
    const items = (await at(dir)) as readonly string[];
    return Promise.all(items.map(async name => ({ name, ...(await lstat(`${dir}\\${name}`)) })));
  };
  return { entries, names, lstat, readlink: at, realpath, list };
});
vi.mock('node:path', async importOriginal => {
  const path = await importOriginal<typeof import('node:path')>();
  return { ...path.win32, default: path.win32 };
});
vi.mock('node:fs/promises', async importOriginal => ({
  ...(await importOriginal<object>()),
  lstat: disk.lstat,
  readlink: disk.readlink,
  realpath: disk.realpath,
}));
vi.mock('@aalis/util-node-nofollow', async original => ({
  ...(await original<object>()),
  atEntry: (path: string, call: (at: string) => unknown) => call(path),
  inDir: (dir: string, call: (at: string) => unknown) => call(dir),
  entriesOf: disk.list,
}));
const { linkedGuards } = await import('../../packages/plugin-reach/src/host-dirs.js');

describe('Windows 的路径写法下，受保护的自己是链接', () => {
  afterEach(() => {
    for (const from of [disk.entries, disk.names]) for (const key of Object.keys(from)) delete from[key];
  });
  const only = (path: string): PathRule => ({ under: path, rest: '^$' });

  it.each<[string, string, readonly PathRule[]]>([
    ['相对的', 'docs\\CLAUDE.md', []],
    ['相对的，正斜杠', './docs/CLAUDE.md', []],
    ['经 .. 退出来的', 'src\\..\\docs\\CLAUDE.md', [only('D:\\proj\\src')]],
    ['带盘符的', 'D:\\proj\\docs\\CLAUDE.md', []],
    ['不带盘符、从盘根起的', '\\proj\\docs\\CLAUDE.md', []],
    ['中间经过另一个链接', 'via\\CLAUDE.md', [only('D:\\proj\\via')]],
    ['短文件名', 'D:\\proj\\DOCS~1\\CLAUDE.md', []],
    ['subst 出来的盘符', 'S:\\docs\\CLAUDE.md', []],
    ['subst 出来的盘符，经过另一个链接', 'S:\\via\\CLAUDE.md', [only('D:\\proj\\via')]],
  ])('指向写成%s（%s）：指到的那一份同样保护，途经的只有它自己', async (_what, target, via) => {
    Object.assign(disk.entries, {
      'D:\\': ['proj'],
      'D:\\proj': ['AGENTS.md', 'docs', 'src', 'via'],
      'D:\\proj\\AGENTS.md': target,
      'D:\\proj\\docs': ['CLAUDE.md'],
      'D:\\proj\\docs\\CLAUDE.md': null,
      'D:\\proj\\src': [],
      'D:\\proj\\via': 'docs',
    });
    Object.assign(disk.names, { 'D:\\proj\\DOCS~1': 'D:\\proj\\docs', 'S:': 'D:\\proj' });
    const guardWrite: PathRule[] = [{ pattern: '/AGENTS\\.md$' }];
    const linked = linkedGuards({ platform: 'win32', guardReadWrite: [], guardWrite }, silentLogger());
    const lists = await linked([{ dir: 'D:\\proj', layers: [], gitDirs: [] }]);
    expect(lists.guardWrite.slice(1)).toEqual([{ path: 'D:\\proj\\docs\\CLAUDE.md' }, ...via]);
  });
});
