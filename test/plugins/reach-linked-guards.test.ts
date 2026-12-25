import { mkdirSync, mkdtempSync, realpathSync, rmSync, symlinkSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { basename, dirname, join, relative } from 'node:path';
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import type { ProtectedLists } from '../../packages/api-reach/src/index.js';
import { linkedGuards } from '../../packages/plugin-reach/src/host-dirs.js';
import { cut, disk, mend } from '../fixtures/disks.js';
import { silentLogger } from '../helpers/silent-logger.js';

// ════════════════════════════════════════════════════════════
// 会话的目录里受保护的链接指到哪（linkedGuards）：看哪些目录、每次按盘上此刻的样子算、不回话的盘怎么办、看多少个为止。算出来的
// 对不对在 reach-service 里
// ════════════════════════════════════════════════════════════

const host = vi.hoisted(() => ({
  /** 列过的目录 */
  listed: [] as string[],
  /** 文件系统不给各项的类型，名叫它的一项又查不了 */
  odd: '',
}));
vi.mock('@aalis/util-node-nofollow', async original => {
  const util = await original<typeof import('../../packages/util-node-nofollow/src/index.js')>();
  const inDir: typeof util.inDir = (dir, call) => {
    host.listed.push(String(dir));
    return util.inDir(dir, call);
  };
  return { ...util, inDir };
});
vi.mock('node:fs/promises', async original => {
  const { withDisk } = await import('../fixtures/disks.js');
  const fs = withDisk(await original<typeof import('node:fs/promises')>());
  const refuse = (code: string) => Promise.reject(Object.assign(new Error(code), { code }));
  const readdir = (at: string, options?: { withFileTypes?: boolean }) =>
    host.odd && options?.withFileTypes ? refuse('EACCES') : fs.readdir(at, options as object);
  const lstat = (at: string, options?: object) =>
    host.odd && basename(String(at)) === host.odd ? refuse('EACCES') : fs.lstat(at, options);
  return { ...fs, readdir, lstat };
});

let root = '';
let warned: unknown[][];
beforeEach(() => {
  root = realpathSync(mkdtempSync(join(tmpdir(), 'zz-linked-')));
  warned = [];
  Object.assign(host, { listed: [], odd: '' });
});
afterEach(async () => {
  await mend();
  rmSync(root, { recursive: true, force: true });
});

const link = (from: string, to: string) => {
  mkdirSync(dirname(join(root, from)), { recursive: true });
  symlinkSync(to, join(root, from));
};
const LISTS: ProtectedLists = {
  platform: process.platform,
  guardReadWrite: [{ pattern: '/\\.env[^/]*(/|$)', byName: true }],
  guardWrite: [
    'AGENTS\\.md$',
    '\\.husky(/|$)',
    '\\.claude$',
    '\\.claude/settings\\.json$',
    '[^/]*\\.git($|/(hooks|modules)(/|$))',
  ].map(pattern => ({ pattern: `/${pattern}`, byName: true as const })),
};
const names = (paths: readonly string[]) => paths.map(path => relative(root, path).replaceAll('\\', '/'));
/** 交回指到的地方：读写都要批的在前 */
const guards = () => {
  const linked = linkedGuards(LISTS, { ...silentLogger(), warn: (...args) => void warned.push(args) });
  return async (
    dir = '.',
    { layers = [], gitDirs = [], extra = [] }: { layers?: string[]; gitDirs?: string[]; extra?: string[] } = {},
  ) => {
    const at = (names: string[]) => names.map(name => join(root, name));
    const lists = await linked([
      { dir: join(root, dir), layers: at(layers), gitDirs: at(gitDirs) },
      ...at(extra).map(dir => ({ dir, layers: [], gitDirs: [] })),
    ]);
    const added = [...lists.guardReadWrite, ...lists.guardWrite].flatMap(rule => ('path' in rule ? [rule.path] : []));
    return names(added);
  };
};

describe('看哪些目录', () => {
  it('自己这一层、里面只有写要批的目录、往下到当前目录的各层；别的子目录里的不看', async () => {
    link('AGENTS.md', 'a');
    link('.husky/pre-commit', '../b');
    link('.husky/deep/x', '../../c');
    link('pkg/AGENTS.md', '../d');
    link('pkg/lib/AGENTS.md', '../../e');
    link('pkg/other/AGENTS.md', '../../f');
    expect(await guards()()).toEqual(['a', 'b', 'c']);
    expect(await guards()('.', { layers: ['pkg', 'pkg/lib'] })).toEqual(['a', 'd', 'e', 'b', 'c']);
  });

  it('仓库的 git 目录，不论叫什么、在不在会话的目录里：只看它自己与钩子，不进子模块的与存对象的；同一个目录只看一遍', async () => {
    for (const dir of ['repo/.git', 'store']) {
      link(`${dir}/hooks/pre-commit`, join(root, `${dir.replace('/.git', '')}.sh`));
      for (const inner of ['modules/a/hooks', 'objects/aa']) mkdirSync(join(root, dir, inner), { recursive: true });
    }
    expect(await guards()('repo', { gitDirs: ['repo/.git', 'store'] })).toEqual(['repo.sh', 'store.sh']);
    expect(names(host.listed)).toEqual(['repo', 'repo/.git', 'store', 'repo/.git/hooks', 'store/hooks']);
    // 当前目录在另一个仓库里的
    Object.assign(host, { listed: [] });
    mkdirSync(join(root, 'repo', 'vendor', '.git', 'modules', 'b'), { recursive: true });
    expect(await guards()('repo', { layers: ['repo/vendor'] })).toEqual(['repo.sh']);
    expect(names(host.listed)).toEqual(['repo', 'repo/vendor', 'repo/.git', 'repo/vendor/.git', 'repo/.git/hooks']);
  });

  it('git 目录在会话的目录外，钩子的目录是链接、指到它里面别处的：接着看', async () => {
    link('store/hooks', 'shared');
    link('store/shared/pre-commit', '../../p/check.sh');
    mkdirSync(join(root, 'p'));
    expect(await guards()('p', { gitDirs: ['store'] })).toEqual(['store/shared', 'p/check.sh']);
  });

  it('读写都要批的目录、依赖包里不看', async () => {
    link('.env.d/bin/python', '../../python');
    link('.husky/.env.d/python', '../../python');
    link('.husky/node_modules/x', '../../y');
    link('.husky/z', '../z');
    expect(await guards()()).toEqual(['z']);
  });

  it('指到的是会话的目录里的目录：接着看里面，指回来的走一圈就停；指到外面的只列它自己', async () => {
    link('p/.husky', 'hooks');
    link('p/hooks/loop', '.');
    link('p/hooks/pre-commit', '../check.sh');
    link('p/.claude', '../team');
    link('team/settings.json', '../p/conf.json');
    expect(await guards()('p')).toEqual(['p/hooks', 'p/check.sh']);
    expect(names(host.listed)).toEqual(['p', 'p/hooks']);
  });

  it('列到的一项查不了（unix socket 的文件这类）：别的照样算', async () => {
    host.odd = 'dev.sock';
    link('AGENTS.md', 'CLAUDE.md');
    mkdirSync(join(root, host.odd));
    expect(await guards()()).toEqual(['CLAUDE.md']);
  });

  it('受保护的目录里装着很多目录：看到两百个为止，近的先看，只记一条日志', async () => {
    link('AGENTS.md', 'a');
    for (let i = 0; i < 250; i++) mkdirSync(join(root, '.husky', `d${i}`, 'deep'), { recursive: true });
    link('.husky/pre-commit', '../b');
    const linked = guards();
    for (let i = 0; i < 2; i++) expect(await linked()).toEqual(['a', 'b']);
    expect([host.listed.length, warned]).toEqual([400, [[expect.stringContaining('各只看 200 个')]]]);
  });

  it('受保护的目录里装着很多链接（数据集的每个文件都是）：同样看到两百个为止', async () => {
    link('AGENTS.md', 'a');
    for (let i = 0; i < 250; i++) link(`.husky/h${i}`, `../data/${i}`);
    const linked = guards();
    for (let i = 0; i < 2; i++) expect(await linked()).toHaveLength(200);
    expect([(await linked())[0], warned]).toEqual(['a', [[expect.stringContaining('各只看 200 个')]]]);
  });

  it('往下的一层名叫 <名字>.git 的不当成 git 目录：里面受保护的目录照样看', async () => {
    link('widgets.git/.husky/pre-commit', '../check.sh');
    expect(await guards()('.', { layers: ['widgets.git'] })).toEqual(['widgets.git/check.sh']);
  });

  it('指到会话的另一个目录里的目录：同样接着看里面；指到它整个的不看', async () => {
    link('p/.husky', '../extra/hooks');
    link('extra/hooks/pre-commit', '../check.sh');
    expect(await guards()('p', { extra: ['extra'] })).toEqual(['extra/hooks', 'extra/check.sh']);
    link('q/.husky', '../extra');
    link('extra/notes', '../real');
    expect(await guards()('q', { extra: ['extra'] })).toEqual([]);
  });
});

it('每次都照盘上此刻的样子算：改了指向、删掉的不留着，名字受保护的链接建过多少都一样', async () => {
  const linked = guards();
  link('.env', 'old');
  for (let n = 0; n < 5; n++) {
    for (let i = 0; i < 150; i++) link(`.env.${n}-${i}`, `x${i}`);
    expect(await linked()).toHaveLength(151);
    for (let i = 0; i < 150; i++) rmSync(join(root, `.env.${n}-${i}`));
  }
  rmSync(join(root, '.env'));
  link('.env', 'now');
  link('AGENTS.md', 'CLAUDE.md');
  expect(await linked()).toEqual(['now', 'CLAUDE.md']);
  rmSync(join(root, '.env'));
  expect(await linked()).toEqual(['CLAUDE.md']);
});

it('指到会话的另一个目录自己或它的上级的不列；只有别的会话有那个目录的照列', async () => {
  link('a/.env', '../b');
  mkdirSync(join(root, 'b'));
  const linked = linkedGuards(LISTS, silentLogger());
  const found = async (...dirs: string[]) => {
    const lists = await linked(dirs.map(dir => ({ dir: join(root, dir), layers: [], gitDirs: [] })));
    return lists.guardReadWrite.length - LISTS.guardReadWrite.length;
  };
  expect([await found('a'), await found('a', 'b')]).toEqual([1, 0]);
});

it('指到的盘不回话：几次签发同时来也至多占一个线程、各等 5 秒，之后的不等；照链接的写法算，同一处只记一次；接回来之后查得到底', async () => {
  disk.dir = join(root, 'nas');
  for (const name of ['prod', 'test', 'dev']) link(`.env.${name}`, `nas/${name}`);
  link('.env.local', join(root, 'nas', 'local'));
  link('.git/hooks/pre-commit', '../../tools/hook');
  link('tools/hook', '../nas/hook');
  link('nas/prod', '../real');
  const linked = guards();
  const timed = async () => {
    const from = performance.now();
    const found = await linked('.', { gitDirs: ['.git'] });
    return [found.sort(), Math.round((performance.now() - from) / 1000)];
  };
  await cut();
  // 途经的 tools/hook 没有记成链接：走到它之后的一级才没回话，从头照写法算
  const written = ['nas/dev', 'nas/local', 'nas/prod', 'nas/test', 'tools/hook'];
  expect(await Promise.all([timed(), timed(), timed()])).toEqual(Array(3).fill([written, 5]));
  expect(await timed()).toEqual([written, 0]);
  expect(disk.most).toBe(1);
  expect(warned.map(([text]) => String(text).includes('没有回话'))).toEqual(Array(5).fill(true));
  await mend();
  expect(await timed()).toEqual([['nas/dev', 'nas/hook', 'nas/local', 'nas/test', 'real'], 0]);
});
