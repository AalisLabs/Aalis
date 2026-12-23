import { dirname } from 'node:path';
import { describe, expect, it } from 'vitest';
import type { ReachCredential, SandboxPolicy } from '../../packages/api-reach/src/index.js';
import {
  type Dir,
  type Item,
  inside,
  mountArgs,
  policyOf,
  viewedBy,
  viewer,
} from '../../packages/plugin-sandbox-os/src/mounts.js';
import { onPlatform } from '../helpers/on-platform.js';

// ════════════════════════════════════════════════════════════
// Linux 沙箱的挂载：一个路径在沙箱里只有三种样子（盖住、只读、可写），由策略直接算（viewer），再按样子排出 bubblewrap 的挂载
// （mountArgs）：与最近的上级挂载样子不同的才绑，自己不能被换掉而里面可写的绑它自己。只测算与排，真的跑在 sandbox-os-bwrap 里
// ════════════════════════════════════════════════════════════

const policy = (over: Partial<SandboxPolicy> = {}): SandboxPolicy => ({
  readDeny: [],
  write: ['/p'],
  approvedWrite: [],
  writeDeny: [],
  alwaysDeny: [],
  network: 'off',
  unixSockets: [],
  dirs: ['/p'],
  ...over,
});
const ENV = { pattern: '/\\.env[^/]*(/|$)', except: [{ pattern: '/\\.env\\.example$' }], byName: true } as const;

describe('一个路径在沙箱里的样子', () => {
  it('可写的根里可写，别处只读；拒读的盖住，压过可写；规则的例外不算', () => {
    const look = viewer(policy({ readDeny: [ENV], writeDeny: [ENV] }));
    expect(look('/p', true).view).toBe('write');
    expect(look('/p/a', false).view).toBe('write');
    expect(look('/pp', true).view, '名字只是开头相同的不算在根里').toBe('read');
    expect(look('/etc/hosts', false).view).toBe('read');
    expect(look('/p/.env', false).view).toBe('hidden');
    expect(look('/home/u/.env.local', false).view).toBe('hidden');
    expect(look('/p/.env.example', false).view).toBe('write');
  });

  it('路径里有换行、在根目录下的同样认', () => {
    const look = viewer(policy({ write: ['/'], writeDeny: [ENV], readDeny: [{ pattern: '^/p/.*/key$' }] }));
    expect(look('/p/a\nb/key', false).view).toBe('hidden');
    expect(look('/', true).view).toBe('write');
    expect(look(inside('/', '.env'), false).view).toBe('read');
    expect(inside('/', 'etc')).toBe('/etc');
  });

  it('一律拒的也盖住', () => {
    expect(viewer(policy({ alwaysDeny: [{ path: '/p/tty' }] }))('/p/tty', false).view).toBe('hidden');
  });

  it('目录看里面建不建得了：只拒它自己的（.vscode）里面照写，整棵拒的（.husky）只读，只拒新建的（packages 下各包）只读', () => {
    const look = viewer(
      policy({
        writeDeny: [
          { pattern: '/(\\.vscode$)', byName: true },
          { pattern: '/(\\.husky(/|$))', byName: true },
          { under: '/p', rest: '^/packages/[^/]+$' },
        ],
      }),
    );
    expect(look('/p/.vscode', true)).toEqual({ view: 'write', fixed: true });
    expect(look('/p/.husky', true)).toEqual({ view: 'read', fixed: true });
    expect(look('/p/packages', true)).toEqual({ view: 'read', fixed: false });
    expect(look('/p/packages/a', true)).toEqual({ view: 'write', fixed: true });
    expect(look('/q/.vscode', true), '可写的根以外本来就换不掉').toEqual({ view: 'read', fixed: false });
  });

  it('写成具体位置的规则：名字里的正则字符按字面比，只是开头相同的不算', () => {
    const look = viewer(policy({ writeDeny: [{ path: '/p/a.b' }, { under: '/p/c+d', rest: '^/x$' }] }));
    expect(look('/p/a.b/f', false).view).toBe('read');
    expect(look('/p/azb', false).view).toBe('write');
    expect(look('/p/a.bc', false).view).toBe('write');
    expect(look('/p/c+d/x', false).view).toBe('read');
    expect(look('/p/ccd/x', false).view).toBe('write');
  });

  it('Windows 上：策略里的反斜杠写成斜杠，换大小写的写法一样中；根目录（C:/）里的照样算在里面', async () => {
    const given = policy({
      write: ['C:\\Proj', 'D:\\'],
      approvedWrite: ['D:\\'],
      dirs: ['C:\\Proj'],
      readWithin: ['C:\\Proj', 'D:\\'],
      readDeny: [ENV, { path: 'C:\\Proj\\Data', except: [{ path: 'C:\\Proj\\Data\\Open' }] }],
      writeDeny: [ENV, { under: 'C:\\Proj', rest: '^/packages/[^/]+$' }],
    });
    const credential = { sandboxPolicy: () => given } as unknown as ReachCredential;
    const { p, look } = await onPlatform('win32', () => {
      const p = policyOf({ credential });
      const view = viewer(p, { readable: p.readWithin });
      const seen = (path: string, dir = false) => view(path, dir).view;
      return {
        p,
        look: [
          seen('C:/Proj/a'),
          seen('C:/Proj/.ENV'),
          seen('C:/Proj/data/x'),
          seen('C:/Proj/Data/Open/x'),
          seen('C:/Proj/Packages', true),
          seen('D:/x'),
          seen('E:/x'),
          inside('D:/', 'x'),
          inside('C:/Proj', 'x'),
        ],
      };
    });
    expect([p.write, p.approvedWrite, p.dirs, p.readWithin]).toEqual([
      ['C:/Proj', 'D:/'],
      ['D:/'],
      ['C:/Proj'],
      ['C:/Proj', 'D:/'],
    ]);
    expect(look).toEqual(['write', 'hidden', 'hidden', 'write', 'read', 'write', 'hidden', 'D:/x', 'C:/Proj/x']);
  });

  it('读限在根里：读的根与可写的根看得到，别处盖住', () => {
    const look = viewer(policy({ readWithin: ['/p'] }), { readable: ['/p', '/usr'] });
    expect(look('/usr/bin/sh', false).view).toBe('read');
    expect(look('/home/u', true).view).toBe('hidden');
    expect(look('/p/a', false).view).toBe('write');
    expect(
      viewer(policy({ readWithin: [], write: ['/x/out'] }), { readable: [] })('/x/out', false).view,
      '批过写的',
    ).toBe('write');
    expect(
      viewer(policy({ readWithin: [], write: ['/x/out'], writeDeny: [{ path: '/x/out/.git' }] }), { readable: [] })(
        '/x/out/.git',
        true,
      ).view,
      '批过写的里面拒写的读得到',
    ).toBe('read');
  });

  it('批过写、还没有的路径经 openings 建：这几处放写，里面别的照自己的样子', () => {
    const look = viewer(policy({ write: ['/x/new/out'] }), { openings: ['/x', '/x/new'] });
    expect(look('/x', true).view).toBe('write');
    expect(look('/x/new', true).view).toBe('write');
    expect(look('/x/old', true).view).toBe('read');
    expect(look('/x/new/out', true).view).toBe('write');
    // 装着它的目录本来盖住的也放写，永远不准的不放
    const hidden = [{ path: '/run' }];
    const seen = (over: Partial<SandboxPolicy>) =>
      viewer(policy(over), { hidden, openings: ['/run/u'] })('/run/u', true);
    expect([seen({}).view, seen({ alwaysDeny: hidden }).view]).toEqual(['write', 'hidden']);
  });

  it('策略之外另要盖住的：盖住，它的例外不盖', () => {
    const look = viewer(policy(), { hidden: [{ path: '/run', except: [{ path: '/run/media' }] }] });
    expect(['/run', '/run/x', '/run/media', '/p'].map(path => look(path, true).view)).toEqual([
      'hidden',
      'hidden',
      'read',
      'write',
    ]);
  });
});

describe('排挂载', () => {
  const item = (path: string, view: Item['view'], over: Partial<Item> = {}): Item => ({
    path,
    view,
    dir: true,
    id: path,
    holder: dirname(path),
    born: 0n,
    fixed: false,
    ...(over.dir === false && over.link === undefined && { standIn: 'zz' }),
    ...over,
  });
  const argsOf = (base: Item['view'], items: readonly Item[]) => mountArgs(base, items, '/s').args;

  it('与上级样子相同的不绑，不同的绑；上级排在下级前面，不看给的先后', () => {
    expect(
      argsOf('read', [
        item('/p/a/.envrc', 'read', { dir: false }),
        item('/p', 'write'),
        item('/p/a', 'write'),
        item('/etc', 'read'),
        item('/p.x', 'read'),
      ]),
    ).toEqual(['--bind-try', '/p', '/p', '--ro-bind-try', '/p/a/.envrc', '/p/a/.envrc']);
  });

  it('盖住：文件绑上它的替身，目录换成进不去的空目录；里面另绑了例外的走得进去、列不出，都绑好之后再改成只读', () => {
    expect(
      argsOf('read', [
        item('/h/.env', 'hidden', { dir: false }),
        item('/h/.ssh', 'hidden'),
        item('/h/data', 'hidden'),
        item('/h/data/ws', 'write'),
        item('/h/data/state', 'hidden'),
        item('/h/links', 'hidden'),
        item('/h/links/a', 'read', { dir: false, link: 'b' }),
      ]),
    ).toEqual([
      ...['--ro-bind', '/s/zz', '/h/.env'],
      ...['--perms', '0000', '--tmpfs', '/h/.ssh'],
      ...['--perms', '0111', '--tmpfs', '/h/data'],
      ...['--bind-try', '/h/data/ws', '/h/data/ws'],
      ...['--perms', '0111', '--tmpfs', '/h/links'],
      ...['--symlink', 'b', '/h/links/a'],
      ...['/h/.ssh', '/h/data', '/h/links'].flatMap(path => ['--remount-ro', path]),
    ]);
    expect(mountArgs('read', [item('/h/.env', 'hidden', { dir: false })], '/s').standIns).toEqual(['zz']);
  });

  it('盖住的目录里照样要看得出有的：各自再盖一次，装着它的每一级都走得进去', () => {
    expect(
      argsOf('read', [
        item('/p', 'write'),
        item('/p/.envs', 'hidden'),
        item('/p/.envs/a', 'read', { dir: false }),
        item('/p/.envs/b', 'hidden', { dir: false, fixed: true }),
        item('/p/.envs/c', 'hidden', { fixed: true }),
        item('/p/.envs/c/d', 'hidden', { dir: false, fixed: true }),
        item('/p/.envs/e', 'hidden', { dir: false, fixed: true, link: 'c' }),
      ]),
    ).toEqual([
      ...['--bind-try', '/p', '/p'],
      ...['--perms', '0111', '--tmpfs', '/p/.envs'],
      ...['--ro-bind-try', '/p/.envs/a', '/p/.envs/a'],
      ...['--ro-bind', '/s/zz', '/p/.envs/b'],
      ...['--perms', '0111', '--tmpfs', '/p/.envs/c'],
      ...['--ro-bind', '/s/zz', '/p/.envs/c/d'],
      ...['--symlink', 'c', '/p/.envs/e'],
      ...['/p/.envs', '/p/.envs/c'].flatMap(path => ['--remount-ro', path]),
    ]);
  });

  it('核对用的一份：每处绑上的一项，带上它自己与装着它的目录是哪一个；在盖住的里面的不带后一个（那是沙箱现建的），链接不算', () => {
    const { mounted } = mountArgs(
      'read',
      [
        item('/p', 'write'),
        item('/p/l', 'read', { dir: false, link: 'x' }),
        item('/h', 'hidden'),
        item('/h/ws', 'write'),
        item('/h/ws/.env', 'hidden', { dir: false }),
        item('/etc', 'read'),
      ],
      '/s',
    );
    expect(mounted).toEqual([
      { path: '/h', view: 'hidden', id: '/h', born: 0n, holder: '/' },
      { path: '/h/ws', view: 'write', id: '/h/ws', born: 0n },
      { path: '/h/ws/.env', view: 'hidden', id: '/h/ws/.env', born: 0n, holder: '/h/ws' },
      { path: '/p', view: 'write', id: '/p', born: 0n, holder: '/' },
    ]);
  });

  it('自己不能被换掉、里面可写的：绑它自己；上级只读时换不掉，不另绑', () => {
    expect(argsOf('read', [item('/p', 'write'), item('/p/.git', 'write', { fixed: true })])).toEqual([
      '--bind-try',
      '/p',
      '/p',
      '--bind-try',
      '/p/.git',
      '/p/.git',
    ]);
    expect(argsOf('read', [item('/q/.husky', 'read', { fixed: true })])).toEqual([]);
  });

  it('符号链接绑不了：上级看得到的不动，上级盖住而它看得到的在沙箱里照样建一个', () => {
    const link = item('/bin', 'read', { dir: false, link: 'usr/bin' });
    expect(argsOf('read', [link])).toEqual([]);
    expect(argsOf('hidden', [link])).toEqual(['--symlink', 'usr/bin', '/bin']);
    expect(argsOf('hidden', [{ ...link, view: 'hidden' }]), '它自己也盖住的不建').toEqual([]);
    expect(
      argsOf('read', [item('/p', 'write'), item('/p/AGENTS.md', 'read', { dir: false, link: 'CLAUDE.md' })]),
    ).toEqual(['--bind-try', '/p', '/p']);
  });
});

describe('命令起来之后，一个目录里面实际是什么样子', () => {
  let ids = 0;
  /** 盘上的一个目录：给了 of 的还是那一个，只是到了别处 */
  const dir = (path: string, up?: Dir, of: Pick<Dir, 'id' | 'born'> = { id: `1:${++ids}`, born: 1n }): Dir => ({
    path,
    id: of.id,
    born: of.born,
    up,
  });
  const w = dir('/w');
  const e = dir('/e');
  const husky = dir('/w/.husky', w);
  const a = dir('/w/a', w);
  const inner = dir('/w/a/.husky', a);
  const pkg = dir('/w/pkg', w);
  const mounts = [
    [e, 'write'],
    [w, 'write'],
    [husky, 'read'],
    [a, 'write'],
    [inner, 'read'],
  ] as const;
  const mounted = mounts.map(([{ path, id, born }, view]) => ({ path, id, born, view }));
  const viewIn = viewedBy('hidden', mounted);

  // 逐种在真的 bubblewrap 上试过
  it.each<[string, Dir, Item['view']]>([
    ['没动过的', husky, 'read'],
    ['没另绑的，照装着它的那个挂载', pkg, 'write'],
    ['同一个挂载里改名', dir('/w/hooks', w, husky), 'read'],
    ['挪进没另绑的目录', dir('/w/pkg/h', pkg, husky), 'read'],
    ['从另绑的目录里挪出来', dir('/w/hooks', w, inner), 'write'],
    ['装着它的、另绑的目录改名', dir('/w/b/.husky', dir('/w/b', w, a), inner), 'read'],
    ['挪到另一个根', dir('/e/hooks', e, husky), 'write'],
    ['装着它的目录挪到另一个根', dir('/e/a/.husky', dir('/e/a', e, a), inner), 'write'],
    ['删掉、原名重建', dir('/w/.husky', w), 'write'],
    ['重建的用上了原来的编号', dir('/w/.husky', w, { id: husky.id, born: 2n }), 'write'],
    ['别的目录挪进只读的里面', dir('/w/.husky/pkg', husky, pkg), 'read'],
    ['只读的里面的挪出来', dir('/w/sub', w, dir('/w/.husky/sub', husky)), 'write'],
    ['不在哪一处挂载里：照根目录', dir('/x'), 'hidden'],
  ])('%s', (_what, at, view) => {
    expect(viewIn(at)).toBe(view);
  });
});
