import { execFileSync } from 'node:child_process';
import {
  appendFileSync,
  chmodSync,
  existsSync,
  linkSync,
  lstatSync,
  mkdirSync,
  readFileSync,
  renameSync,
  rmSync,
  statSync,
  symlinkSync,
  truncateSync,
  utimesSync,
  writeFileSync,
} from 'node:fs';
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import type { RollbackResult } from '../../packages/api-checkpoint/src/index.js';
import type { MutationReader } from '../../packages/api-storage/src/index.js';
import type { RegisteredTool } from '../../packages/api-tools/src/index.js';
import { Ledger } from '../../packages/plugin-checkpoint/src/ledger.js';
import { revert } from '../../packages/plugin-checkpoint/src/revert.js';
import { CheckpointServiceImpl } from '../../packages/plugin-checkpoint/src/service.js';
import { registerFileTools } from '../../packages/plugin-tool-system/src/tools/file.js';
import { stubBoundTools } from '../fixtures/bound-tools.js';
import { realDiskCheckpoint, type Tree } from '../fixtures/real-disk-checkpoint.js';
import { stream } from '../helpers/interleave.js';

// ════════════════════════════════════════════════════════════
// 真实磁盘上的回滚与撤销：一轮里经本机文件视图改过的路径，不论改动的次序、种类、几步是不是同时做、中间有没有被命令动过，回滚后都回到
// 这一轮之前，没有错误与冲突；撤销后回到回滚之前。命令动过、又没有备份的如实报。这一轮之后被人改过的不动。
// ════════════════════════════════════════════════════════════

let disk: Awaited<ReturnType<typeof realDiskCheckpoint>>;
beforeEach(async () => {
  disk = await realDiskCheckpoint();
});
afterEach(() => disk.close());

type Files = typeof disk.files;
/** 命令对工作目录里的文件做的 */
const command = {
  rm: (path: string) => rmSync(disk.at(path), { recursive: true }),
  write: (path: string, content: string) => disk.put(path, content),
  append: (path: string, content: string) => appendFileSync(disk.at(path), content),
  move: (from: string, to: string) => renameSync(disk.at(from), disk.at(to)),
};
/** 超过备份上限的内容 */
const BIG = '大'.repeat(400);
/** 没回去的原因 */
const stillAt = (path: string) => `没有移回，还在 ${disk.at(path)}：那里面或原处里面有之后又被改过的，或比不了的`;
const NOT_WRITTEN = '没有写回：原处里面有之后又被改过的，或比不了的';

const mode = (path: string) => (statSync(disk.at(path)).mode & 0o777).toString(8);

/** 工作目录此刻的样子，连同各个文件与目录的权限位 */
const seen = () => {
  const tree = disk.tree();
  const entries = Object.entries(tree).filter(([, content]) => !content?.startsWith('-> '));
  return { tree, modes: Object.fromEntries(entries.map(([path]) => [path, mode(path)])) };
};

/** 跑一轮 body：回滚回到这一轮之前，撤销回到回滚之前（回滚没有动文件的没有撤销），权限位也是 */
async function restored(body: () => Promise<unknown>, about?: () => string) {
  const start = seen();
  await disk.turn(body);
  const done = seen();
  if (!(await disk.recorded())) return;
  const none = { errors: [], conflicts: [] };
  expect({ ...(await disk.rollback()), ...seen() }, about?.()).toEqual({ ...start, ...none });
  expect(new Set(disk.restored()).size, about?.()).toBe(disk.restored().length);
  if (JSON.stringify(done) === JSON.stringify(start)) return;
  expect({ ...(await disk.undo()), ...seen() }, about?.()).toEqual({ ...done, ...none });
}

/** 跑 body，其间检查点读磁盘经 change 换过几样的只读者 */
async function reading(change: (files: MutationReader) => Partial<MutationReader>, body: () => Promise<unknown>) {
  const { record } = Ledger.prototype;
  const spy = vi.spyOn(Ledger.prototype, 'record').mockImplementation(function (this: Ledger, files, ...rest) {
    const { lstat, createReadStream } = files;
    return record.call(this, { lstat, createReadStream, ...change(files) }, ...rest);
  });
  try {
    await body();
  } finally {
    spy.mockRestore();
  }
}

/** 跑 body，其间检查点每看一次磁盘之前调 before */
const onLook = (before: () => void, body: () => Promise<unknown>) =>
  reading(
    files => ({
      lstat: at => {
        before();
        return files.lstat(at);
      },
    }),
    body,
  );

const putAll = (files: Record<string, string>) => {
  for (const [path, content] of Object.entries(files)) disk.put(path, content);
};

describe('回滚回到这一轮之前，撤销回到回滚之前', () => {
  it.each<[string, Record<string, string>, (files: Files) => Promise<unknown>]>([
    [
      '折叠后同名、磁盘上是两个的目录合成一个',
      { 'docs/ı/readme': '一', 'docs/i/readme': '二' },
      async files => {
        await files.write('docs/i/readme', '合并过');
        await files.move('docs/ı', 'docs/tmp');
        await files.move('docs/tmp/readme', 'docs/i/readme.old');
        await files.rmdir('docs/tmp');
      },
    ],
    [
      '目录移到折叠后同名的另一处，原处写进新的，移到的那里又建了同名的目录',
      { 'i/k': 'k0' },
      async files => {
        await files.move('i', 'ı');
        await files.write('i/x', '新写的');
        await files.mkdir('ı/x');
      },
    ],
    [
      '改目录里的文件、目录移走、原处写成文件',
      { 'conf/a.yaml': '原文' },
      async files => {
        await files.write('conf/a.yaml', '改过');
        await files.move('conf', 'conf.d');
        await files.write('conf', '合成一个文件');
      },
    ],
    [
      '文件移进新建的目录，那个目录顶替文件，上级又套进来，再移回去',
      { 'a/x': 'x0' },
      async files => {
        await files.move('a/x', 'b/x');
        await files.move('b', 'a/x');
        await files.move('a', 'b/x');
        await files.move('b/x', 'a/x');
      },
    ],
    [
      '一个目录移进另一个，那一个移到它的原处里面，里面的一个又移出来',
      { 'a/s/x': 'x0', 'b/x': 'x1' },
      async files => {
        await files.move('b', 'a/x');
        await files.move('a', 'b/y');
        await files.move('b/y/s', 'a/x');
      },
    ],
    [
      '一个目录里移出的一个装下另一个，另一个里又装着它，文件移到它的原处',
      { 'a/k': 'k0', 'c/s/v/q': 'q0' },
      async files => {
        await files.move('c/s/v', 't');
        await files.move('c', 'a/y');
        await files.move('a', 't/s');
        await files.move('t/s/k', 'c/k');
      },
    ],
    [
      '几个目录换着原处，里面各有移过来的，命令又把一个挪到搬空了的那里',
      { 'a/k': 'k0', 'b/y': 'y0', 'c/s/v/q': 'q0' },
      async files => {
        await files.move('b', 't');
        await files.move('a/k', 'w');
        await files.move('c', 't/s');
        await files.move('t/s/s', 'b');
        await files.write('t/x', '新写的');
        await files.move('w', 'b/s');
        command.move('t', 'a');
      },
    ],
    [
      '两个目录换了名字，原先在里面的又移回它的原处，那时已在另一个里面',
      { 'p/d/x': 'x0', 'z/y': 'y0' },
      async files => {
        await files.move('p/d', 't');
        await files.move('p', 'q');
        await files.move('z', 'p');
        await files.move('t', 'p/d');
      },
    ],
    [
      '新建的目录移走、原处写成文件',
      {},
      async files => {
        await files.write('conf/a.yaml', '新写的');
        await files.move('conf', 'conf.d');
        await files.write('conf', '合成一个文件');
      },
    ],
    [
      '文件删掉、同名建目录写进去',
      { conf: '原来是一个文件' },
      async files => {
        await files.delete('conf');
        await files.write('conf/a.yaml', '拆成目录里的文件');
      },
    ],
    [
      '文件移走、同名建目录写进去',
      { conf: '原来是一个文件' },
      async files => {
        await files.move('conf', 'conf.bak');
        await files.write('conf/a.yaml', '拆成目录里的文件');
      },
    ],
    [
      '新建空目录、改名',
      {},
      async files => {
        await files.mkdir('新目录');
        await files.move('新目录', 'docs');
      },
    ],
    [
      '删掉一个空目录',
      { 'd/x': 'x' },
      async files => {
        await files.move('d/x', 'x');
        await files.rmdir('d');
      },
    ],
    [
      '新建的文件改名、再改过、删掉',
      {},
      async files => {
        await files.write('draft', '草稿');
        await files.move('draft', 'final');
        await files.write('final', '定稿');
        await files.delete('final');
      },
    ],
    [
      '新建的目录改名、改过里面的、删掉',
      {},
      async files => {
        await files.write('out/a', 'a1');
        await files.move('out', 'dist');
        await files.write('dist/a', 'a2');
        await files.delete('dist');
      },
    ],
    [
      '目录搬进它自己原来的位置里',
      { 'd/x': 'x0', 'd/y': BIG },
      async files => {
        await files.move('d', 'e');
        await files.move('e', 'd/x');
      },
    ],
    [
      '目录搬空删掉、换成别的目录，再在里面写',
      { 'd/x': BIG, 'e/x': 'x0' },
      async files => {
        await files.move('d/x', 'x');
        await files.rmdir('d');
        await files.move('e', 'd');
        await files.write('d/x', 'x1');
      },
    ],
    [
      '移进新建的两级目录、再移走，把那两级整个删掉',
      { a: 'a0' },
      async files => {
        await files.move('a', 'd/s/a');
        await files.move('d/s/a', 'b');
        await files.delete('d');
      },
    ],
    [
      '删掉的空目录下面又建了目录，连它一起移走',
      { 'd/s/x': 'x0' },
      async files => {
        await files.move('d/s/x', 'x');
        await files.rmdir('d/s');
        await files.rmdir('d');
        await files.mkdir('d/s/n');
        await files.move('d', 'e');
      },
    ],
  ])('%s', async (_name, before, body) => {
    putAll(before);
    await restored(() => body(disk.files));
  });

  it.each<[string, Record<string, string>, (files: Files) => Promise<unknown>]>([
    [
      '建目录、命令删掉、写成文件',
      {},
      async files => {
        await files.write('out/a.txt', 'a');
        command.rm('out');
        await files.write('out', '写成了文件');
      },
    ],
    [
      '改写原有文件、命令删掉、同名建目录写进去',
      { out: '原文' },
      async files => {
        await files.write('out', '改过');
        command.rm('out');
        await files.write('out/a.txt', 'a');
      },
    ],
    [
      '改过目录里的文件、命令删掉目录、再写同一个文件',
      { 'd/x': 'x0' },
      async files => {
        await files.write('d/x', 'x1');
        command.rm('d');
        await files.write('d/x', 'x2');
      },
    ],
    [
      '改过的文件移走、命令在原处又建了一个',
      { 'a.txt': 'a0' },
      async files => {
        await files.write('a.txt', 'a1');
        await files.move('a.txt', 'b.txt');
        command.write('a.txt', '命令建的');
      },
    ],
    [
      '没改过的文件移走、命令改了移到的那份',
      { 'a.txt': 'a0' },
      async files => {
        await files.move('a.txt', 'b.txt');
        command.append('b.txt', '，命令加的');
      },
    ],
    [
      '文件移走、命令把移到的那份换成了空目录',
      { 'a.txt': 'a0' },
      async files => {
        await files.move('a.txt', 'b/c');
        command.rm('b/c');
        await files.mkdir('b/c');
      },
    ],
    [
      '新建的文件移走、命令删掉',
      {},
      async files => {
        await files.write('tmp.py', '脚本');
        await files.move('tmp.py', 'scripts/tmp.py');
        command.rm('scripts/tmp.py');
      },
    ],
    [
      '改过的文件移走、命令删掉',
      { 'tmp.py': '原文' },
      async files => {
        await files.write('tmp.py', '脚本');
        await files.move('tmp.py', 'scripts/tmp.py');
        command.rm('scripts/tmp.py');
      },
    ],
    [
      '新建的目录改名、命令删掉',
      {},
      async files => {
        await files.write('out/sub/a.txt', 'a');
        await files.move('out', 'dist');
        await files.move('dist/sub', 'sub');
        command.rm('dist');
        command.rm('sub');
      },
    ],
    [
      '新建的目录移走、命令删掉，别的目录移到同一处',
      { 'old/x': 'x0' },
      async files => {
        await files.write('build/a', 'a');
        await files.move('build', 'dist');
        command.rm('dist');
        await files.move('old', 'dist');
      },
    ],
    [
      '改过的文件，命令换成了空目录',
      { a: 'a0' },
      async files => {
        await files.write('a', 'a1');
        command.rm('a');
        mkdirSync(disk.at('a'));
      },
    ],
    [
      '大文件移走，命令在原处写的那份经视图删掉',
      { a: BIG },
      async files => {
        await files.move('a', 'b');
        command.write('a', '命令写的');
        await files.delete('a');
      },
    ],
    [
      '大文件从改过名的目录里移走，命令在那里写的那份经视图删掉',
      { 'z/a': BIG },
      async files => {
        await files.move('z', 'd');
        await files.move('d/a', 'o');
        command.write('d/a', '命令写的');
        await files.delete('d/a');
      },
    ],
    [
      '文件移走，命令把它写到超过备份上限，再经视图覆写',
      { a: 'a0' },
      async files => {
        await files.move('a', 'b');
        command.write('b', BIG);
        await files.write('b', 'b1');
      },
    ],
    [
      '移进新建的目录，命令在原处又写了一份',
      { a: 'a0' },
      async files => {
        await files.move('a', 'd/a');
        command.write('a', '命令写的');
      },
    ],
    [
      '大文件移走，原处建成目录、移进去的文件原处又被命令写了一份',
      { a: 'a0', big: BIG },
      async files => {
        await files.move('big', 'moved');
        await files.move('a', 'big/a');
        command.write('a', '命令写的');
      },
    ],
    [
      '文件移走再删掉，别的文件移到它原处，那个文件的原处被命令占了',
      { a: 'a0', b: 'b0' },
      async files => {
        await files.move('a', 'e');
        await files.move('b', 'a');
        command.write('b', '命令写的');
        await files.delete('e');
      },
    ],
    [
      '命令建了几级目录，文件移进去又移走，命令把它们删掉',
      { a: 'a0' },
      async files => {
        mkdirSync(disk.at('d/1/2/3/4'), { recursive: true });
        await files.move('a', 'd/1/2/3/4/a');
        await files.move('d/1/2/3/4/a', 'b');
        command.rm('d');
      },
    ],
    [
      '目录移走之后，命令在原处建了一个，文件移进去又移走，命令把它删掉',
      { a: 'a0', 'd/x': 'x0' },
      async files => {
        await files.move('d', 'e');
        mkdirSync(disk.at('d'));
        await files.move('a', 'd/a');
        await files.move('d/a', 'b');
        command.rm('d');
      },
    ],
    [
      '目录移走、改过里面的文件，它的位置移来了别的文件，那个文件的原处又被命令写了',
      { a: 'a0', 'd/x': 'x0', 'd/y': 'y0' },
      async files => {
        await files.move('d', 'e');
        await files.write('e/x', 'x1');
        await files.move('a', 'd');
        command.write('a', '命令写的');
      },
    ],
    [
      '目录移走、里面的大文件再移走，它们的位置都移来了别的文件，那两个文件的原处又被命令写了',
      { a: 'a0', b: 'b0', 'd/x': BIG, 'd/y': BIG },
      async files => {
        await files.move('d', 'e');
        await files.move('e/x', 'o');
        await files.move('b', 'e/x');
        command.write('b', '命令写的');
        await files.move('a', 'd');
        command.write('a', '命令写的');
      },
    ],
    [
      '目录移走之后，命令在原处建了一个空的，经视图删掉',
      { 'e/x': 'x0' },
      async files => {
        await files.move('e', 'd/x');
        mkdirSync(disk.at('e'));
        await files.rmdir('e');
      },
    ],
  ])('中间被命令动过：%s', async (_name, before, body) => {
    putAll(before);
    await restored(() => body(disk.files));
  });

  it('不分大小写的卷上，同一个目录换一种大小写移走、再在原处写', async ctx => {
    putAll({ 'Docs/a.md': 'a0', 'Docs/b.md': 'b0' });
    if (!existsSync(disk.at('docs'))) return ctx.skip(); // 分大小写的卷上是两个目录
    await restored(async () => {
      await disk.files.write('docs/A.md', 'a1');
      await disk.files.move('docs', 'old');
      await disk.files.write('Docs/a.md', 'a2');
    });
  });

  it('只改大小写的改名，之后命令又改了它', async () => {
    disk.put('a.txt', 'a0');
    await restored(async () => {
      await disk.files.move('a.txt', 'A.txt');
      command.append('A.txt', '，命令加的');
    });
  });

  it('只改大小写的改名，之后命令把它删了：写回来的不当成移到的那份清掉', async () => {
    disk.put('a.txt', 'a0');
    await restored(async () => {
      await disk.files.move('a.txt', 'A.txt');
      command.rm('A.txt');
    });
  });

  it('只改大小写的改名，之后命令把名字改了回去，上级也换了一种大小写：已经在原处', async ctx => {
    disk.put('d/x', BIG);
    if (!existsSync(disk.at('D'))) return ctx.skip(); // 分大小写的卷上是两个目录
    await disk.turn(async () => {
      await disk.files.move('d/x', 'd/X');
      command.move('d/X', 'd/x');
      command.move('d', 'D');
    });
    expect(await disk.rollback()).toEqual({ tree: { 'D/': null, 'D/x': BIG }, errors: [], conflicts: [] });
  });

  it('只改大小写的改名，之后命令把名字改了回去', async () => {
    putAll({ 'a.txt': 'a0', 'docs/x': 'x0', 'big.txt': BIG });
    await disk.turn(async () => {
      for (const [from, to] of [
        ['a.txt', 'A.txt'],
        ['docs', 'Docs'],
        ['big.txt', 'BIG.txt'],
      ]) {
        await disk.files.move(from, to);
        command.move(to, from);
      }
    });
    expect(await disk.rollback()).toEqual({
      tree: { 'a.txt': 'a0', 'big.txt': BIG, 'docs/': null, 'docs/x': 'x0' },
      errors: [],
      conflicts: [],
    });
  });

  describe('不分大小写的卷上，两样东西前后占过只差大小写的名字', () => {
    beforeEach(ctx => {
      disk.put('caseless', '');
      if (!existsSync(disk.at('CASELESS'))) return ctx.skip();
      command.rm('caseless');
    });

    it('新建的被命令删掉，原有的移到那里：不当成新建的删掉', async () => {
      disk.put('e/x', BIG);
      await restored(async () => {
        await disk.files.write('d/x', '新写的');
        command.rm('d');
        await disk.files.move('E/x', 'D/X');
      });
    });

    it('目录移走，又移进换了写法新建的上级里：撤销不把移回来的当成别人放的', async () => {
      putAll({ 'a/s/z': 'z1', 'b/s/z': 'z0', 'b/x': 'x0' });
      await restored(async () => {
        await disk.files.move('a/s', 'a/y');
        await disk.files.delete('b/x');
        await disk.files.move('B', 'A/S/Z');
        await disk.files.move('A/S/Z', 'B/S/Z');
      });
    });

    it.skipIf(process.getuid?.() === 0)('目录没移成，命令给它换了大小写，再经视图移走：回到原来的写法', async () => {
      disk.put('top/d/x', 'x0');
      const before = disk.tree();
      await disk.turn(async () => {
        await disk.files.write('top/d/x', '改过');
        chmodSync(disk.at('top'), 0o555);
        await expect(disk.files.move('top/d', 'out')).rejects.toThrow('EACCES');
        chmodSync(disk.at('top'), 0o755);
        command.move('top/d', 'top/D');
        await disk.files.move('top/D', 'out');
      });
      expect(await disk.rollback()).toEqual({ tree: before, errors: [], conflicts: [] });
    });

    it('有两个名字的大文件移走，命令给它换了大小写：认得出，移回去', async () => {
      disk.put('a', BIG);
      linkSync(disk.at('a'), disk.at('b'));
      await disk.turn(async () => {
        await disk.files.move('a', 'x');
        command.move('x', 'X');
      });
      expect(await disk.rollback()).toEqual({ tree: { a: BIG, b: BIG }, errors: [], conflicts: [] });
    });

    it('命令写的改过、命令又换了大小写，再经视图删掉：放回时照后来的写法', async () => {
      await disk.turn(async () => {
        await disk.files.mkdir('n');
        command.write('n/c', '命令写的');
        await disk.files.write('n/c', '改过');
        command.move('n/c', 'n/C');
        await disk.files.delete('n/C');
      });
      expect(await disk.rollback()).toEqual({ tree: { 'n/': null, 'n/C': '命令写的' }, errors: [], conflicts: [] });
    });

    it('空目录移走，原处新建的目录命令又改成它的写法：回去的不当成新建的删掉', async () => {
      mkdirSync(disk.at('box'));
      await restored(async () => {
        await disk.files.move('box', 'old');
        await disk.files.mkdir('Box');
        command.move('Box', 'box');
      });
    });

    it.each<[string, (files: Files) => Promise<unknown>]>([
      ['改过', files => files.write('p/e/x', 'x1')],
      ['删掉', files => files.delete('p/e/x')],
      [
        '改过、目录没移成，',
        async files => {
          await files.write('p/e/x', 'x1');
          await expect(files.move('p/e', 'p/e/in')).rejects.toThrow();
        },
      ],
    ])('%s目录里的文件，命令改了目录名的大小写，再把目录移走：目录与里面的都回去，名字也是原来的', async (_name, body) => {
      putAll({ 'p/e/x': 'x0', 'p/e/big': BIG });
      await restored(async () => {
        await body(disk.files);
        command.move('p/e', 'p/E');
        await disk.files.move('p/E', 'd');
        await disk.files.write('d/new', '新写的');
      });
    });

    it('清空的目录由换了写法新建的顶替，里面留着命令放的：名字也改回', async () => {
      disk.put('e/x', 'x0');
      await disk.turn(async () => {
        await disk.files.move('e/x', 'x');
        await disk.files.rmdir('e');
        await disk.files.mkdir('E');
        command.write('E/built', '命令写的');
      });
      const done = disk.tree();
      const tree = { 'e/': null, 'e/built': '命令写的', 'e/x': 'x0' };
      expect(await disk.rollback()).toEqual({ tree, errors: [], conflicts: [] });
      expect(await disk.undo()).toEqual({ tree: done, errors: [], conflicts: [] });
    });

    it('改过的文件，命令删掉、换一种写法重写：名字也改回', async () => {
      disk.put('a', 'a0');
      await restored(async () => {
        await disk.files.write('a', 'a1');
        command.rm('a');
        command.write('A', '命令写的');
      });
    });

    it.each<[string, () => Promise<unknown>]>([
      ['删掉', () => disk.files.delete('a')],
      [
        '移走再删掉',
        async () => {
          await disk.files.move('a', 'b');
          await disk.files.delete('b');
        },
      ],
    ])('文件%s，命令换一种写法在原处写了一份：名字也改回', async (_name, body) => {
      disk.put('a', 'a0');
      await restored(async () => {
        await body();
        command.write('A', '命令写的');
      });
    });

    it('文件删掉，命令换一种写法写了一份、经视图改过、又被命令换成大文件：大文件不盖掉', async () => {
      disk.put('a', 'a0');
      await disk.turn(async () => {
        await disk.files.delete('a');
        command.write('A', '命令写的');
        await disk.files.write('A', '改过');
        command.write('A', BIG);
      });
      expect(await disk.rollback()).toEqual({ tree: { A: BIG }, errors: ['a', 'A'], conflicts: [] });
    });

    it('文件移走再删掉，别的文件换一种写法移到它原处，那个文件的原处被命令占了', async () => {
      putAll({ a: 'a0', b: 'b0' });
      await restored(async () => {
        await disk.files.move('a', 'e');
        await disk.files.move('b', 'A');
        command.write('b', '命令写的');
        await disk.files.delete('e');
      });
    });

    it('文件移走，命令换一种写法在原处写的那份经视图删掉：原处还给原来的', async () => {
      disk.put('a', 'a0');
      await restored(async () => {
        await disk.files.move('a', 'b');
        command.write('A', '命令写的');
        await disk.files.delete('A');
      });
    });

    it('目录改大小写又被命令改回，里面的改过、移过：都回得去', async () => {
      putAll({ 'd/f': BIG, 'd/g': 'g0' });
      await restored(async () => {
        await disk.files.move('d', 'D');
        await disk.files.move('D/f', 'D/f2');
        command.move('D', 'd');
        await disk.files.write('d/g', 'g1');
      });
    });

    it('目录搬空删掉，命令换一种写法建了空的：里面的移回，名字与权限位都是原来的', async () => {
      disk.put('d/x', 'x0');
      chmodSync(disk.at('d'), 0o700);
      await restored(async () => {
        await disk.files.move('d/x', 'y');
        await disk.files.rmdir('d');
        mkdirSync(disk.at('D'));
      });
    });

    it('文件删掉、原处新建了一层层的目录，命令换了它的大小写：清掉，写回文件', async () => {
      disk.put('k', 'k0');
      await restored(async () => {
        await disk.files.delete('k');
        await disk.files.mkdir('k/sub');
        command.move('k', 'K');
      });
    });

    it('别的移到一样原有的原处，之后有人换了它的大小写：各归各的', async () => {
      putAll({ b: 'b0', big: BIG });
      const start = seen();
      await disk.turn(async () => {
        await disk.files.move('b', 'z');
        await disk.files.move('big', 'b');
      });
      command.move('b', 'B');
      expect({ ...(await disk.rollback()), ...seen() }).toEqual({ ...start, errors: [], conflicts: [] });
    });

    it('改过再移走的，之后有人改了移到的那份的大小写与权限位：写回原处时照后来的', async () => {
      disk.put('a', 'a0');
      await disk.turn(async () => {
        await disk.files.write('a', 'a1');
        await disk.files.move('a', 'b');
      });
      command.move('b', 'B');
      chmodSync(disk.at('B'), 0o600);
      expect({ ...(await disk.rollback()), ...seen() }).toEqual({
        tree: { a: 'a0' },
        modes: { a: '600' },
        errors: [],
        conflicts: [],
      });
    });

    it('改过里面的再移走的目录，之后有人换了它的大小写、又改了里面的：不动它，原处写回', async () => {
      disk.put('d/x', 'x0');
      await disk.turn(async () => {
        await disk.files.write('d/x', 'x1');
        await disk.files.move('d', 'e');
      });
      command.move('e', 'E');
      command.write('E/x', '主人写的');
      expect(await disk.rollback()).toEqual({
        tree: { 'E/': null, 'E/x': '主人写的', 'd/': null, 'd/x': 'x0' },
        errors: ['d'],
        conflicts: ['e/x'],
      });
    });

    it('大文件移走，命令换一种写法在原处写的那份经视图删掉：大文件移回，不被盖掉', async () => {
      disk.put('a', BIG);
      await disk.turn(async () => {
        await disk.files.move('a', 'b');
        command.write('A', '命令写的');
        await disk.files.delete('A');
      });
      expect(await disk.rollback()).toEqual({ tree: { a: BIG }, errors: [], conflicts: [] });
    });

    it('文件删掉，命令换一种写法在原处写的那份经视图移走：留在移到的地方，原处还给原来的', async () => {
      disk.put('a', 'a0');
      await disk.turn(async () => {
        await disk.files.delete('a');
        command.write('A', BIG);
        await disk.files.move('A', 'z');
      });
      expect(await disk.rollback()).toEqual({ tree: { a: 'a0', z: BIG }, errors: [], conflicts: [] });
    });

    it('文件移走，之后有人把移到的那份改了大小写又改了内容：不动', async () => {
      disk.put('notes.md', 'n0');
      await disk.turn(() => disk.files.move('notes.md', 'Old.md'));
      command.move('Old.md', 'old.md');
      disk.put('old.md', '主人改的');
      expect(await disk.rollback()).toEqual({
        tree: { 'notes.md': 'n0', 'old.md': '主人改的' },
        errors: [],
        conflicts: ['Old.md'],
      });
    });

    describe('移走的目录里几样换过名字，装着这个目录的上级换了大小写', () => {
      const recase = () => command.move('proj', 'Proj');
      const swap: Array<[string, string]> = [
        ['x', 't'],
        ['y', 'x'],
        ['t', 'y'],
      ];
      const shift: Array<[string, string]> = [
        ['y', 'z'],
        ['x', 'y'],
      ];
      const during = (body: () => Promise<unknown>) => disk.turn(() => body().then(recase));
      const after = (body: () => Promise<unknown>) => disk.turn(body).then(recase);

      it.each([
        ['互换，上级是之后有人换的', swap, after],
        ['互换，上级是这一轮里命令换的', swap, during],
        ['往后挪一个，上级是之后有人换的', shift, after],
        ['往后挪一个，上级是这一轮里命令换的', shift, during],
      ])('%s：都回去，撤销也都回去', async (_name, moves, run) => {
        putAll({ 'proj/d/x': '甲', 'proj/d/y': '乙' });
        await run(async () => {
          await disk.files.move('proj/d', 'proj/e');
          for (const [from, to] of moves) await disk.files.move(`proj/e/${from}`, `proj/e/${to}`);
        });
        const done = disk.tree();
        const none = { errors: [], conflicts: [] };
        const start = { 'Proj/': null, 'Proj/d/': null, 'Proj/d/x': '甲', 'Proj/d/y': '乙' };
        expect(await disk.rollback()).toEqual({ tree: start, ...none });
        expect(await disk.undo()).toEqual({ tree: done, ...none });
      });
    });

    describe('空目录删掉，换一种大小写又有了，里面的文件之后有人改过：文件与目录都不动，报目录没有回去', () => {
      it.each<[string, () => Promise<unknown>]>([
        ['她新写的', () => disk.files.write('out/log', '她写的')],
        [
          '命令写的、她改过',
          async () => {
            disk.put('out/log', '命令写的');
            await disk.files.write('out/log', '她改的');
          },
        ],
        ['移进去的', () => disk.files.move('log', 'out/log')],
      ])('%s', async (name, body) => {
        mkdirSync(disk.at('Out'));
        if (name === '移进去的') disk.put('log', '原文');
        await disk.turn(async () => {
          await disk.files.rmdir('Out');
          await body();
        });
        disk.put('out/log', '主人改的');
        expect(await disk.rollback()).toEqual({
          tree: { 'out/': null, 'out/log': '主人改的', ...(name === '移进去的' && { log: '原文' }) },
          errors: ['Out'],
          conflicts: ['out/log'],
        });
        expect(disk.reasons()).toEqual([NOT_WRITTEN]);
      });
    });

    describe('没有备份、移走又移了回来的，之后有人换了它的大小写：没有要撤的，不动', () => {
      it.each<[string, Record<string, string>, string, string]>([
        ['目录', { 'Docs/x': 'x0' }, 'Docs', 'docs'],
        ['超过上限的文件', { 'data.bin': BIG }, 'data.bin', 'Data.bin'],
      ])('%s', async (_name, start, from, to) => {
        putAll(start);
        await disk.turn(async () => {
          await disk.files.move(from, 'tmp1');
          await disk.files.move('tmp1', from);
        });
        command.move(from, to);
        const left = disk.tree();
        expect(await disk.rollback()).toEqual({ tree: left, errors: [], conflicts: [] });
      });

      it('目录，里面改过的之后又有人改了', async () => {
        disk.put('Docs/x', 'x0');
        await disk.turn(async () => {
          await disk.files.move('Docs', 'tmp1');
          await disk.files.write('tmp1/x', 'x1');
          await disk.files.move('tmp1', 'Docs');
        });
        command.move('Docs', 'docs');
        disk.put('docs/x', '主人改的');
        expect(await disk.rollback()).toEqual({
          tree: { 'docs/': null, 'docs/x': '主人改的' },
          errors: [],
          conflicts: ['Docs/x'],
        });
      });
    });

    it('只换了大小写的，之后有人改过里面的或它自己：盘上是同一处，只报一次', async () => {
      putAll({ 'readme.md': '原文', 'docs/x': 'x0' });
      await disk.turn(async () => {
        await disk.files.move('readme.md', 'README.md');
        await disk.files.write('docs/x', 'x1');
        await disk.files.move('docs', 'Docs');
      });
      disk.put('README.md', '主人改的');
      disk.put('Docs/x', '主人改的');
      const { conflicts } = await disk.rollback();
      expect(conflicts.map(path => path.toLowerCase()).sort()).toEqual(['docs/x', 'readme.md']);
    });

    it.skipIf(process.getuid?.() === 0)('只换了大小写的文件之后读不出内容：只报一次', async () => {
      disk.put('readme.md', '原文');
      await disk.turn(() => disk.files.move('readme.md', 'README.md'));
      chmodSync(disk.at('README.md'), 0);
      await expect(disk.rollback()).rejects.toThrow('EACCES');
      chmodSync(disk.at('README.md'), 0o644);
      expect(disk.reasons()).toEqual([expect.stringContaining('EACCES')]);
    });

    it('目录移走又移了回来，里面的改过，之后有人删了目录、放了只差大小写的文件：不说成目录没有写回', async () => {
      disk.put('A/x', 'x0');
      await disk.turn(async () => {
        await disk.files.move('A', 'b');
        await disk.files.write('b/x', 'x1');
        await disk.files.move('b', 'A');
      });
      command.rm('A');
      disk.put('a', '主人放的');
      expect(await disk.rollback()).toEqual({ tree: { a: '主人放的' }, errors: [], conflicts: ['A/x'] });
    });

    it('移走的目录里改过的文件之后有人删了，装着它们的上级也换了大小写：目录不动', async () => {
      disk.put('proj/d/x', 'x0');
      await disk.turn(async () => {
        await disk.files.move('proj/d', 'proj/e');
        await disk.files.write('proj/e/x', 'x1');
      });
      command.rm('proj/e/x');
      command.move('proj', 'Proj');
      expect(await disk.rollback()).toEqual({
        tree: { 'Proj/': null, 'Proj/d/': null, 'Proj/d/x': 'x0', 'Proj/e/': null },
        errors: ['proj/d'],
        conflicts: ['proj/e/x'],
      });
      expect(disk.reasons()).toEqual([stillAt('Proj/e')]);
    });

    it('目录移走又移了回来，里面改过的之后又有人改了，装着它的上级换了大小写：不说成没有移回', async () => {
      disk.put('proj/d/x', 'x0');
      await disk.turn(async () => {
        await disk.files.move('proj/d', 'proj/e');
        await disk.files.write('proj/e/x', 'x1');
        await disk.files.move('proj/e', 'proj/d');
      });
      disk.put('proj/d/x', '主人改的');
      command.move('proj', 'Proj');
      expect(await disk.rollback()).toEqual({
        tree: { 'Proj/': null, 'Proj/d/': null, 'Proj/d/x': '主人改的' },
        errors: [],
        conflicts: ['proj/d/x'],
      });
    });

    it.skipIf(process.platform === 'win32')(
      '文件删掉又新建，之后有人改了权限位、换了上级的大小写：写回时照后来的权限位',
      async () => {
        disk.put('proj/f', 'f0');
        await disk.turn(async () => {
          await disk.files.delete('proj/f');
          await disk.files.write('proj/f', 'f1');
        });
        chmodSync(disk.at('proj/f'), 0o600);
        command.move('proj', 'Proj');
        expect(await disk.rollback()).toEqual({ tree: { 'Proj/': null, 'Proj/f': 'f0' }, errors: [], conflicts: [] });
        expect(mode('Proj/f')).toBe('600');
      },
    );

    it('同一处先后删掉两个没有备份的目录，写法不同：各报各的', async () => {
      disk.put('A/x', 'x0');
      await disk.turn(async () => {
        await disk.files.delete('A');
        disk.put('a/y', '命令写的');
        await disk.files.delete('a');
      });
      mkdirSync(disk.at('A'));
      expect(await disk.rollback()).toEqual({ tree: { 'A/': null }, errors: ['A', 'a'], conflicts: [] });
    });

    it('移走的目录之后换了大小写，里面改过的文件又读不出了：报出来，不动它', async () => {
      disk.put('src/f', 'f0');
      await disk.turn(async () => {
        await disk.files.move('src', 'Lib');
        await disk.files.write('Lib/f', 'f1');
      });
      command.move('Lib', 'lib');
      chmodSync(disk.at('lib/f'), 0);
      const reading = disk.rollback().finally(() => chmodSync(disk.at('lib/f'), 0o644));
      await expect(reading).rejects.toThrow('EACCES');
      expect(disk.tree()['lib/f']).toBe('f1');
    });

    describe('这一轮里移走了目录、动过里面的一个文件，之后有人把目录与文件都换了大小写', () => {
      const moved = () => disk.files.move('src', 'Lib');
      const recase = () => {
        command.move('Lib', 'lib');
        command.move('lib/Read.md', 'lib/READ.md');
      };

      it.each<[string, () => Promise<unknown>]>([
        ['移走之后改了它', () => moved().then(() => disk.files.write('Lib/Read.md', '她改的'))],
        ['改了它之后移走', () => disk.files.write('src/Read.md', '她改的').then(moved)],
      ])('%s，之后的人又改了它：不动他改的，原处写回', async (_name, body) => {
        disk.put('src/Read.md', '原文');
        await disk.turn(body);
        recase();
        disk.put('lib/READ.md', '主人改的');
        expect(await disk.rollback()).toEqual({
          tree: { 'lib/': null, 'lib/READ.md': '主人改的', 'src/': null, 'src/Read.md': '原文' },
          errors: ['src'],
          conflicts: ['Lib/Read.md'],
        });
        expect(disk.reasons()).toEqual([stillAt('lib')]);
      });

      it('新建了它，之后的人又改了它：不删', async () => {
        disk.put('src/k', 'k0');
        await disk.turn(async () => {
          await moved();
          await disk.files.write('Lib/Read.md', '她写的');
        });
        recase();
        disk.put('lib/READ.md', '主人改的');
        expect(await disk.rollback()).toEqual({
          tree: { 'lib/': null, 'lib/READ.md': '主人改的', 'lib/k': 'k0' },
          errors: ['src'],
          conflicts: ['Lib/Read.md'],
        });
      });

      it('改了它，之后的人只改了它的权限位：都回去，权限位照后来的', async () => {
        disk.put('src/Read.md', '原文');
        await disk.turn(async () => {
          await moved();
          await disk.files.write('Lib/Read.md', '她改的');
        });
        recase();
        chmodSync(disk.at('lib/READ.md'), 0o600);
        expect(await disk.rollback()).toEqual({
          tree: { 'src/': null, 'src/Read.md': '原文' },
          errors: [],
          conflicts: [],
        });
        expect(mode('src/Read.md')).toBe('600');
      });
    });

    it('搬空删掉的目录，命令换一种写法建回来：名字也改回', async () => {
      disk.put('d/x', 'x0');
      await restored(async () => {
        await disk.files.delete('d/x');
        await disk.files.rmdir('d');
        mkdirSync(disk.at('D'));
      });
    });

    it.each<[string, () => Promise<unknown>]>([
      ['往里写了文件', () => disk.files.write('D/n', '新写的')],
      ['空着', () => disk.files.mkdir('D')],
    ])('空目录删掉，换一种大小写重建、%s，之后有人把大小写改了回来：原来的空目录还在', async (_name, again) => {
      mkdirSync(disk.at('d'));
      await disk.turn(async () => {
        await disk.files.rmdir('d');
        await again();
      });
      command.move('D', 'd');
      expect(await disk.rollback()).toEqual({ tree: { 'd/': null }, errors: [], conflicts: [] });
    });

    describe('目录移走之后命令换了它的大小写', () => {
      const recased = async (then?: () => Promise<unknown>) => {
        await disk.files.move('e', 'd');
        command.move('d', 'D');
        await then?.();
      };

      it('里面的文件改成了大文件：照样换回', async () => {
        disk.put('e/x', 'x0');
        await disk.turn(() => recased(() => disk.files.write('D/x', BIG)));
        expect(await disk.rollback()).toEqual({ tree: { 'e/': null, 'e/x': 'x0' }, errors: [], conflicts: [] });
      });

      it('里面改过的文件，之后又有人改了：目录不移回', async () => {
        disk.put('e/x', 'x0');
        await disk.turn(() => recased(() => disk.files.write('D/x', 'x1')));
        disk.put('D/x', '主人改的');
        expect(await disk.rollback()).toEqual({
          tree: { 'D/': null, 'D/x': '主人改的', 'e/': null, 'e/x': 'x0' },
          errors: ['e'],
          conflicts: ['D/x'],
        });
      });

      it('是空目录，又删掉了：建回来', async () => {
        mkdirSync(disk.at('e'));
        await restored(() => recased(() => disk.files.rmdir('D')));
      });
    });

    it('往目录里写了新的，命令换了目录的大小写之后移走它：新写的删掉', async () => {
      disk.put('d/y', 'y0');
      await restored(async () => {
        await disk.files.write('d/x', '新建的');
        command.move('d', 'D');
        await disk.files.move('D', 'e');
      });
    });

    it('目录里的文件改过，命令换了目录的大小写之后移走它、又占了原处：写回原处，移走的那份清掉', async () => {
      disk.put('d/x', 'x0');
      await disk.turn(async () => {
        await disk.files.write('d/x', 'x1');
        command.move('d', 'D');
        await disk.files.move('D', 'e');
        command.write('d/new', '命令写的');
      });
      expect(await disk.rollback()).toEqual({
        tree: { 'd/': null, 'd/new': '命令写的', 'd/x': 'x0', 'e/': null },
        errors: ['d'],
        conflicts: [],
      });
    });

    it('文件删掉，回不去的链接换一种写法占着它的原处：链接不动', async () => {
      disk.put('B', 'b0');
      symlinkSync('别处', disk.at('l'));
      await disk.turn(async () => {
        await disk.files.delete('B');
        await disk.files.move('l', 'b');
        command.write('l', BIG);
      });
      expect(await disk.rollback()).toEqual({
        tree: { b: '-> 别处', l: BIG },
        errors: ['l', 'B'],
        conflicts: [],
      });
    });

    it('同一批里用两种写法往一个新目录里写，之后移走它、在原处再写', async () => {
      await restored(async () => {
        await Promise.all([disk.files.write('new/a', 'a'), disk.files.write('NEW/b', 'b'), disk.files.mkdir('New/c')]);
        await disk.files.move('new', 'old');
        await disk.files.write('new/a', 'a2');
      });
    });

    it('同一批里目录移到一处，另一样用别的写法移进去', async () => {
      putAll({ a: 'a0', b: 'b0' });
      await restored(async () => {
        await disk.files.mkdir('from');
        await Promise.all([
          // 哪一个先排上不定：排在后面时那里已经有了，报目标已存在
          disk.files.move('from', 'to/Dir').catch(() => {}),
          disk.files.move('a', 'to/dir/a'),
          disk.files.write('to/DIR/c', 'c'),
        ]);
        await disk.files.write('to/dir/a', 'a1');
        await disk.files.move('to/dir', 'last');
      });
    });

    it('原有的移走，在那里新建：移得回去', async () => {
      disk.put('a', BIG);
      await disk.chat('t1', async () => {
        await disk.files.move('a', 'b');
        await disk.files.write('A', '新写的');
      });
      expect(await disk.rollbackFrom('t1', 'code')).toMatchObject({ complete: true, tree: { a: BIG }, errors: [] });
    });

    it('目录移走之后被命令删掉，别的目录移到那里：各归各的', async () => {
      putAll({ 'd/x': 'x0', 'e/x': 'x1' });
      await disk.turn(async () => {
        await disk.files.move('d', 'a');
        command.rm('a');
        await disk.files.move('e', 'A');
      });
      expect(await disk.rollback()).toEqual({ tree: { 'e/': null, 'e/x': 'x1' }, errors: ['d'], conflicts: [] });
      expect(disk.reasons()).toEqual(['移走之后已经不在了，没有备份，回不来']);
    });
  });

  // 折叠后相同、APFS 上却是两个文件的一对名字；分大小写的卷上同样是两个
  describe('不分组合写法的卷上，两种写法是同一个文件', () => {
    const [nfc, nfd] = ['NFC', 'NFD'].map(form => 'é'.normalize(form));
    beforeEach(ctx => {
      disk.put(nfd, 'e0');
      if (!existsSync(disk.at(nfc))) return ctx.skip();
    });

    it.each<[string, () => Promise<unknown>]>([
      [
        '新建的，之后往里新写、移进大文件',
        async () => {
          await disk.files.write(`${nfc}/s/new`, '新写的');
          command.move(nfc, nfd);
          await disk.files.write(`${nfd}/s/fresh`, '新写的');
          await disk.files.move('big', `${nfd}/s/t/big`);
        },
      ],
      [
        '移来的，里面改过的在另一个移过的目录里',
        async () => {
          await disk.files.write('d/s/x', '改过');
          await disk.files.move('d/s', 'd/t');
          await disk.files.move('d', nfc);
          command.move(nfc, nfd);
        },
      ],
    ])('目录换了一种写法，里面的都认得出：%s', async (_name, body) => {
      command.rm(nfd);
      putAll({ big: BIG, 'd/s/x': 'x0' });
      const before = disk.tree();
      await disk.turn(body);
      expect(await disk.rollback()).toEqual({ tree: before, errors: [], conflicts: [] });
    });

    it('改过的，命令换一种写法重写、经视图又改过：写回，名字也改回', async () => {
      await restored(async () => {
        await disk.files.write(nfd, 'e1');
        command.rm(nfd);
        command.write(nfc, '命令写的');
        await disk.files.write(nfc, 'e2');
      });
    });

    it.each<[string, () => Promise<unknown>]>([
      ['改过', () => disk.files.write(nfd, 'e1')],
      ['删掉', () => disk.files.delete(nfd)],
    ])('%s的，之后有人换一种写法重写：不动', async (_name, body) => {
      await disk.turn(body);
      rmSync(disk.at(nfd), { force: true });
      disk.put(nfc, '主人写的');
      const { tree, errors, conflicts } = await disk.rollback();
      expect([tree, errors, conflicts.length]).toEqual([{ [nfc]: '主人写的' }, [], 1]);
    });
  });

  describe('写法折叠后相同、磁盘上是两个文件的：各归各的', () => {
    const [dotless, dotted] = ['kapı.txt', 'kapi.txt'];

    it('两个都改过', async () => {
      putAll({ [dotless]: 'a0', [dotted]: 'b0' });
      await restored(async () => {
        await disk.files.write(dotless, 'a1');
        await disk.files.write(dotted, 'b1');
        await disk.files.write(dotless, 'a2');
      });
    });

    // 别的系统上 ln 没有 -P
    it.skipIf(process.platform !== 'darwin')('同一个链接的两个名字，删掉一个：另一个还在', async () => {
      symlinkSync('别处', disk.at(dotted));
      execFileSync('/bin/ln', ['-P', disk.at(dotted), disk.at(dotless)]);
      await disk.files.delete(dotless);
      expect(disk.tree()).toEqual({ [dotted]: '-> 别处' });
    });

    it('改过一个，删掉另一个', async () => {
      putAll({ [dotless]: 'a0', [dotted]: 'b0' });
      await restored(async () => {
        await disk.files.write(dotless, 'a1');
        await disk.files.delete(dotted);
      });
    });

    it('新建一个，改原有的另一个', async () => {
      disk.put(dotted, 'b0');
      await restored(async () => {
        await disk.files.write(dotless, '新建的');
        await disk.files.write(dotted, 'b1');
      });
    });

    it('一个改名成另一个，再新建一个原来的名字', async () => {
      disk.put(dotless, 'a0');
      await restored(async () => {
        await disk.files.move(dotless, dotted);
        await disk.files.write(dotless, '新建的');
        await disk.files.write(dotted, 'a1');
      });
    });

    it('删掉一个，新建另一个，两个再各改过', async () => {
      disk.put(dotless, 'a0');
      await restored(async () => {
        await disk.files.delete(dotless);
        await disk.files.write(dotted, '新建的');
        await disk.files.write(dotless, 'a1');
        await disk.files.write(dotted, '又改过');
      });
    });

    it('一个改名成另一个，命令在原处放了大文件：大文件不盖掉', async () => {
      disk.put(dotless, 'a0');
      await disk.turn(async () => {
        await disk.files.move(dotless, dotted);
        command.write(dotless, BIG);
      });
      expect(await disk.rollback()).toEqual({
        tree: { [dotless]: BIG, [dotted]: 'a0' },
        errors: [dotless],
        conflicts: [],
      });
    });

    it('一个回不去的大文件停在那里，另一个照样写回', async () => {
      putAll({ [dotless]: 'a0', b: BIG });
      await disk.turn(async () => {
        await disk.files.write(dotless, 'a1');
        await disk.files.move('b', dotted);
        command.write('b', `${BIG}，命令写的`);
      });
      expect(await disk.rollback()).toEqual({
        tree: { [dotless]: 'a0', [dotted]: BIG, b: `${BIG}，命令写的` },
        errors: ['b'],
        conflicts: [],
      });
    });

    it('一个之后又被人改了：只有它不动', async () => {
      putAll({ [dotless]: 'a0', [dotted]: 'b0' });
      await disk.turn(async () => {
        await disk.files.write(dotless, 'a1');
        await disk.files.write(dotted, 'b1');
      });
      disk.put(dotless, '主人改的');
      expect(await disk.rollback()).toEqual({
        tree: { [dotless]: '主人改的', [dotted]: 'b0' },
        errors: [],
        conflicts: [dotless],
      });
    });

    it('一个目录改过里面的再移走，之后有人又改了移到的那份：不动', async () => {
      putAll({ 'kapı/y': 'a0', 'kapi/x': 'b0' });
      await disk.turn(async () => {
        await disk.files.write('kapı/y', 'a1');
        await disk.files.write('kapi/x', 'b1');
        await disk.files.move('kapi', 'e');
      });
      disk.put('e/x', '主人改的');
      expect(await disk.rollback()).toEqual({
        tree: { 'e/': null, 'e/x': '主人改的', 'kapi/': null, 'kapi/x': 'b0', 'kapı/': null, 'kapı/y': 'a0' },
        errors: ['kapi'],
        conflicts: ['e/x'],
      });
    });

    it('两个目录里各改过同名的', async () => {
      putAll({ 'kapı/x': 'a0', 'kapi/x': 'b0' });
      await restored(async () => {
        await disk.files.write('kapı/x', 'a1');
        await disk.files.write('kapi/x', 'b1');
      });
    });

    it.each<[string, Record<string, string>, () => Promise<unknown>]>([
      [
        '改过一个，另一个在原处新建',
        { 'd/kapı': 'a0', 'd/kapi': 'b0' },
        async () => {
          await disk.files.move('d', 'e');
          await disk.files.write('e/kapi', 'b1');
          await disk.files.write('d/kapı', '新建的');
        },
      ],
      [
        '一个是移来的目录，另一个移走、在原处新建',
        { 'g/y': 'y0', 'kapi/x': 'x0' },
        async () => {
          await disk.files.move('g', 'kapı');
          await disk.files.move('kapi', 'e');
          await disk.files.write('kapi/x', '新建的');
        },
      ],
      [
        '一个是移进去的目录，另一个随上级移走、在原处新建',
        { 'g/y': 'y0', 'd/kapi/x': 'x0' },
        async () => {
          await disk.files.move('d', 'e');
          await disk.files.write('d/kapi/x', '新建的');
          await disk.files.move('g', 'e/kapı');
        },
      ],
    ])('移走的目录回来，盖住新建过的同名的：%s', async (_name, before, body) => {
      putAll(before);
      await restored(body);
    });

    it('改过一个，命令删掉它之后新建另一个', async () => {
      disk.put(dotless, 'a0');
      await restored(async () => {
        await disk.files.write(dotless, 'a1');
        command.rm(dotless);
        await disk.files.write(dotted, '新建的');
      });
    });

    it('改过一个，新建的另一个由命令换了大小写又改过', async ctx => {
      disk.put(dotless, 'a0');
      if (existsSync(disk.at('KAPı.txt')) === false) return ctx.skip(); // 分大小写的卷上换了大小写就是另一个文件
      await restored(async () => {
        await disk.files.write(dotless, 'a1');
        await disk.files.write(dotted, '新建的');
        command.move(dotted, 'KAPI.txt');
        await disk.files.write('KAPI.txt', '又改过');
      });
    });

    it('删掉一个、新建另一个，之后有人改了新建的：删掉的照样写回', async () => {
      disk.put(dotless, 'a0');
      await disk.turn(async () => {
        await disk.files.delete(dotless);
        await disk.files.write(dotted, '新建的');
      });
      disk.put(dotted, '主人改的');
      const tree = { [dotless]: 'a0', [dotted]: '主人改的' };
      expect(await disk.rollback()).toEqual({ tree, errors: [], conflicts: [dotted] });
    });

    it('新建一个，之后有人把它改名成另一个、原处留了指过去的链接：都不动', async () => {
      await disk.turn(() => disk.files.write(dotless, '新建的'));
      command.move(dotless, dotted);
      symlinkSync(dotted, disk.at(dotless));
      const tree = { [dotless]: `-> ${dotted}`, [dotted]: '新建的' };
      expect(await disk.rollback()).toEqual({ tree, errors: [], conflicts: [dotless] });
    });

    it('改过一个，再移走指到它的另一个', async () => {
      disk.put(dotted, 'b0');
      symlinkSync(dotted, disk.at(dotless));
      await restored(async () => {
        await disk.files.write(dotted, 'b1');
        await disk.files.move(dotless, 'link');
      });
    });

    it('改过一个，再删掉指到它的另一个：链接回不来，如实报', async () => {
      disk.put(dotted, 'b0');
      symlinkSync(dotted, disk.at(dotless));
      await disk.turn(async () => {
        await disk.files.write(dotted, 'b1');
        await disk.files.delete(dotless);
      });
      expect(await disk.rollback()).toEqual({ tree: { [dotted]: 'b0' }, errors: [dotless], conflicts: [] });
    });
  });

  it('大文件移进新建的目录，移到它原处的文件原处又被命令写了一份：写回之后都回得去', async () => {
    putAll({ a: 'a0', big: BIG });
    await disk.turn(async () => {
      await disk.files.move('big', 'd/big');
      await disk.files.move('a', 'big');
      command.write('a', '命令写的');
    });
    expect(await disk.rollback()).toEqual({ tree: { a: 'a0', big: BIG }, errors: [], conflicts: [] });
    expect(disk.restored()).toEqual(['a', 'big']);
  });

  it('大文件移走，命令移回了它、又在移到的地方另放了一份：已经在原处，那一份不动', async () => {
    disk.put('a', BIG);
    await disk.turn(async () => {
      await disk.files.move('a', 'b');
      command.move('b', 'a');
      command.write('b', '命令写的');
    });
    expect(await disk.rollback()).toEqual({ tree: { a: BIG, b: '命令写的' }, errors: [], conflicts: [] });
    expect(disk.restored()).toEqual([]);
  });

  it('大文件连着移了两次，原处被命令放了大文件：留在现在的位置，不算回去了', async () => {
    disk.put('a', BIG);
    const taken = `${BIG}，命令写的`;
    await disk.turn(async () => {
      await disk.files.move('a', 'b');
      await disk.files.move('b', 'c');
      command.write('a', taken);
    });
    expect(await disk.rollback()).toEqual({ tree: { a: taken, c: BIG }, errors: ['a'], conflicts: [] });
    expect(disk.restored()).toEqual([]);
  });

  it('命令在空出来的原处写的，又经视图移走：留在移到的地方，原处还给原来的', async () => {
    disk.put('a', BIG);
    await disk.turn(async () => {
      await disk.files.move('a', 'b');
      command.write('a', '命令写的');
      await disk.files.move('a', 'z');
    });
    expect(await disk.rollback()).toEqual({ tree: { a: BIG, z: '命令写的' }, errors: [], conflicts: [] });
  });

  it('改过里面的一样之后整个目录移走，命令在原处写的，又经视图移走：各是各的', async () => {
    putAll({ 'd/x': 'x0', 'd/y': 'y0' });
    await disk.turn(async () => {
      await disk.files.write('d/x', '改过');
      await disk.files.move('d', 'e');
      disk.put('d/y', '命令写的');
      await disk.files.move('d/y', 'z');
    });
    expect(await disk.rollback()).toEqual({
      tree: { 'd/': null, 'd/x': 'x0', 'd/y': 'y0', z: '命令写的' },
      errors: [],
      conflicts: [],
    });
  });

  it('大文件移走，命令在原处写的那份经视图改过、又被命令删掉：大文件移回，不被盖掉', async () => {
    disk.put('big', BIG);
    await disk.turn(async () => {
      await disk.files.move('big', 'z');
      command.write('big', '命令写的');
      await disk.files.write('big', '改过');
      command.rm('big');
    });
    expect(await disk.rollback()).toEqual({ tree: { big: BIG }, errors: [], conflicts: [] });
  });

  it('命令在空出来的原处写的，经视图移走、又改过：在移到的地方换回命令写的', async () => {
    disk.put('a', 'a0');
    await disk.turn(async () => {
      await disk.files.move('a', 'b');
      command.write('a', '命令写的');
      await disk.files.move('a', 'z');
      await disk.files.write('z', '改过');
    });
    expect(await disk.rollback()).toEqual({ tree: { a: 'a0', z: '命令写的' }, errors: [], conflicts: [] });
  });

  it('命令写的一份经视图改过、又移到删掉的文件的原处：那里写回原来的', async () => {
    putAll({ a: 'a0', b: 'b0' });
    await disk.turn(async () => {
      await disk.files.delete('a');
      command.write('a', '命令写的');
      await disk.files.write('a', '改过');
      await disk.files.delete('b');
      await disk.files.move('a', 'b');
    });
    expect(await disk.rollback()).toEqual({ tree: { a: 'a0', b: 'b0' }, errors: [], conflicts: [] });
  });

  it('大文件移走，命令先后在原处写了两份，前一份经视图删掉、后一份经视图改过，大文件之后有人改了：后一份换回命令写的', async () => {
    disk.put('a', BIG);
    await disk.turn(async () => {
      await disk.files.move('a', 'b');
      command.write('a', '前一份');
      await disk.files.delete('a');
      command.write('a', '后一份');
      await disk.files.write('a', '改过');
    });
    disk.put('b', '主人写的');
    expect(await disk.rollback()).toEqual({ tree: { a: '后一份', b: '主人写的' }, errors: [], conflicts: ['b'] });
  });

  it.each<[string, (files: Files) => Promise<unknown>]>([
    [
      '文件移出、目录删掉',
      async files => {
        await files.move('d/x', 'q');
        await files.rmdir('d');
      },
    ],
    ['目录移走', files => files.move('d', 'e')],
  ])('%s，原处新建的目录里命令写的同名文件经视图删掉：原来的回去，不被盖掉', async (_name, away) => {
    for (const content of ['x0', BIG]) {
      disk.put('d/x', content);
      await disk.turn(async () => {
        await away(disk.files);
        await disk.files.mkdir('d');
        command.write('d/x', '命令写的');
        await disk.files.delete('d/x');
      });
      expect(await disk.rollback()).toEqual({ tree: { 'd/': null, 'd/x': content }, errors: [], conflicts: [] });
    }
  });

  it('改过的文件移到移走的目录的原处，之后又改了目录里的，命令占了它自己的原处：先写回它，目录与里面的跟着回去', async () => {
    putAll({ 'd/x': 'x0', f: 'f0' });
    await restored(async () => {
      await disk.files.write('f', 'f1');
      await disk.files.move('d', 'e');
      await disk.files.move('f', 'd');
      await disk.files.write('e/x', 'x1');
      command.write('f', '命令写的');
    });
  });

  it('新建的目录移到删掉的目录的原处，命令占了它自己的原处、又往里面写了：原来的文件照样写回', async () => {
    disk.put('d/x', 'x0');
    await disk.turn(async () => {
      await disk.files.delete('d/x');
      await disk.files.rmdir('d');
      await disk.files.mkdir('n');
      await disk.files.move('n', 'd');
      command.write('d/z', '命令写的');
      mkdirSync(disk.at('n'));
    });
    expect(await disk.rollback()).toEqual({
      tree: { 'd/': null, 'd/x': 'x0', 'd/z': '命令写的', 'n/': null },
      errors: [],
      conflicts: [],
    });
  });

  it('改过的文件，命令换成了指到别处的链接：不经它写，也不动指到的，如实报', async () => {
    putAll({ a: 'a0', v: 'v0' });
    await disk.turn(async () => {
      await disk.files.write('a', 'a1');
      command.rm('a');
      symlinkSync('v', disk.at('a'));
    });
    expect(await disk.rollback()).toEqual({ tree: { a: '-> v', v: 'v0' }, errors: ['a'], conflicts: [] });
    expect(disk.reasons()).toEqual(['原处现在是别的东西，没有盖掉它']);
  });

  it('命令在新建的目录里写的，经视图移出去：留在移到的地方，目录删掉', async () => {
    await disk.turn(async () => {
      await disk.files.mkdir('d');
      command.write('d/built', BIG);
      await disk.files.move('d/built', 'built');
    });
    expect(await disk.rollback()).toEqual({
      tree: { built: BIG },
      errors: [],
      conflicts: [],
    });
  });

  it('命令把文件换成目录，经视图改了里面命令写的：里面的写回命令写的，原来的文件回不来，如实报', async () => {
    disk.put('d', 'd0');
    await disk.turn(async () => {
      await disk.files.write('d', 'd1');
      command.rm('d');
      command.write('d/x', '命令写的');
      await disk.files.write('d/x', 'x1');
    });
    expect(await disk.rollback()).toEqual({
      tree: { 'd/': null, 'd/x': '命令写的' },
      errors: ['d'],
      conflicts: [],
    });
  });

  it.each<[string, () => void, string]>([
    ['小文件，又移回了原处', () => disk.put('s', 's0'), 's'],
    ['小文件', () => disk.put('s', 's0'), 'z'],
    ['大文件', () => disk.put('s', BIG), 'z'],
    ['链接', () => symlinkSync('目标', disk.at('s')), 'z'],
    ['目录', () => disk.put('s/x', 'x0'), 'z'],
  ])('移进新建的目录、目录改名、再移出来的%s：命令随后在目录里写的同名的不当成它', async (_name, prepare, to) => {
    prepare();
    if (to === 's') chmodSync(disk.at('s'), 0o755);
    const start = seen();
    await disk.turn(async () => {
      await disk.files.move('s', 'n/s');
      await disk.files.move('n', 'm');
      await disk.files.move('m/s', to);
      command.write('m/s', '命令写的');
    });
    const { tree, modes } = seen();
    const back = {
      tree: { ...start.tree, 'm/': null, 'm/s': '命令写的' },
      modes: { ...start.modes, 'm/': modes['m/'], 'm/s': modes['m/s'] },
    };
    expect({ ...(await disk.rollback()), ...seen() }).toEqual({ ...back, errors: [], conflicts: [] });
    if (to === 's') return; // 已经在原处，回滚没有动文件
    expect({ ...(await disk.undo()), ...seen() }).toEqual({ tree, modes, errors: [], conflicts: [] });
  });

  it.each<[string, () => void]>([
    ['空目录', () => mkdirSync(disk.at('s'))],
    ['大文件', () => disk.put('s', BIG)],
    ['链接', () => symlinkSync('目标', disk.at('s'))],
    ['装着东西的目录', () => disk.put('s/x', 'x0')],
  ])('%s移走，命令在原处放了刚好等于上限的文件：让开，撤销时放回', async (name, prepare) => {
    prepare();
    await restored(async () => {
      await (name === '空目录' ? disk.files.rmdir('s') : disk.files.move('s', 'z'));
      command.write('s', 'x'.repeat(1024));
    });
  });

  it.each<[string, () => Promise<unknown>]>([
    [
      '别的又移到它移到过的地方，它再移走',
      async () => {
        await disk.files.move('d', 'e');
        command.move('e', 'd');
        await disk.files.move('q', 'e');
        await disk.files.move('d', 'f');
      },
    ],
    [
      '装过它的新目录删掉',
      async () => {
        await disk.files.move('d', 'n/d');
        command.move('n/d', 'd');
        await disk.files.delete('n');
      },
    ],
    [
      '里面改过的再改',
      async () => {
        await disk.files.write('d/x', 'x1');
        await disk.files.move('d', 'e');
        command.move('e', 'd');
        await disk.files.write('d/x', 'x2');
        await disk.files.write('e/x', '另写的');
      },
    ],
    [
      '里面还移过大文件',
      async () => {
        await disk.files.move('d/big', 'd/big2');
        await disk.files.move('d', 'e');
        command.move('e', 'd');
      },
    ],
    [
      '里面还移过大文件，别的又移到它移到过的地方',
      async () => {
        await disk.files.move('d/big', 'd/big2');
        await disk.files.move('d', 'e');
        command.move('e', 'd');
        await disk.files.move('q', 'e');
      },
    ],
  ])('移走的目录被命令移回了原处，%s：回得去，不报它没了', async (_name, body) => {
    putAll({ 'd/x': 'x0', 'd/big': BIG, q: 'q0' });
    await restored(body);
  });

  it.each<[string, () => Promise<unknown>]>([
    [
      '目录移走，里面的大文件移到它原处',
      async () => {
        await disk.files.move('a', 't');
        await disk.files.move('t/big', 'a');
      },
    ],
    [
      '目录移出来，命令删掉空了的上级，它又移到上级那里',
      async () => {
        await disk.files.move('a/s', 't');
        await disk.files.move('a/big', 'big');
        command.rm('a');
        await disk.files.move('t', 'a');
      },
    ],
  ])('%s：都回得去', async (_name, body) => {
    putAll({ 'a/big': BIG, 'a/s/z': 'z0' });
    await restored(body);
  });

  it.each<[string, string, string]>([
    ['先移走的', 'b', 'a'],
    ['后移走的', 'a', 'b'],
  ])('两个目录互相占着，%s原处另有命令放的大文件：它回不去，不留说不清的临时名字，撤销回到原样', async (_name, stuck, other) => {
    putAll({ 'a/x': 'a0', 'b/x': 'b0' });
    await disk.turn(async () => {
      await disk.files.move(stuck === 'b' ? 'b' : 'a', 't');
      await disk.files.move(other, `${stuck}/in`);
      await disk.files.move('t', other);
      if (stuck === 'a') await disk.files.move('a/in', 'a/in2');
      command.write(`${stuck}/big`, BIG);
    });
    const done = seen();
    const { tree, errors, conflicts } = await disk.rollback();
    expect(conflicts).toEqual([]);
    expect(errors).toContain(stuck);
    // 临时名字上的，报的就是它在哪
    for (const path of Object.keys(tree).filter(path => path.endsWith('.tmp/')))
      expect(errors).toContain(path.slice(0, -1));
    expect({ ...(await disk.undo()), ...seen() }).toEqual({ ...done, errors: [], conflicts: [] });
  });

  it('两个目录互相占着、都回不去，让过路的目录与它里面的文件：各回原来停的地方', async () => {
    putAll({ 'd/x': 'd0', 'e/in2': 'i0' });
    await disk.turn(async () => {
      await disk.files.move('e/in2', 'e/in');
      await disk.files.move('e', 't');
      await disk.files.move('d', 'e');
      await disk.files.move('t', 'd/sub');
      command.write('d/big', BIG);
    });
    const before = disk.tree();
    const { errors, ...result } = await disk.rollback();
    expect(result).toEqual({ tree: before, conflicts: [] });
    expect(errors.sort()).toEqual(['d', 'e', 'e/in2']);
  });

  it('占着上级位置的目录回不去：下级不放进它里面', async () => {
    putAll({ 'a/s/z': 'z0', 'b/y': 'y0' });
    await disk.turn(async () => {
      await disk.files.move('a/s', 't');
      await disk.files.rmdir('a');
      await disk.files.move('b', 'a');
      command.write('b', BIG);
    });
    const before = disk.tree();
    const { errors, ...result } = await disk.rollback();
    expect(result).toEqual({ tree: before, conflicts: [] });
    expect(errors.sort()).toEqual(['a', 'a/s', 'b']);
  });

  it('目录的原处另有命令放的大文件，里面的几层挪开过又放回：只有它回不去', async () => {
    putAll({ 'a/x': BIG, 'a/s/z': 'z0' });
    await disk.turn(async () => {
      await disk.files.move('a', 't');
      await disk.files.move('t/x', 't/s/x2');
      await disk.files.move('t/s', 'a/n');
      command.write('a/big', BIG);
    });
    expect(await disk.rollback()).toEqual({
      tree: { 'a/': null, 'a/big': BIG, 'a/s/': null, 'a/s/z': 'z0', 'a/x': BIG, 't/': null },
      errors: ['a'],
      conflicts: [],
    });
  });

  it('移走的目录里的目录再改名、改里面的：一层层回去', async () => {
    putAll({ 'a/c/x': 'x0', 'a/c/big': BIG });
    await restored(async () => {
      await disk.files.move('a', 'b');
      await disk.files.move('b/c', 'b/d');
      await disk.files.write('b/d/x', 'x1');
      await disk.files.move('b/d/big', 'b/big');
    });
  });

  it('命令写的一份经视图删掉，那里又新建过一个、移走了：命令写的放回那里', async () => {
    await disk.turn(async () => {
      command.write('p', '命令写的');
      await disk.files.delete('p');
      await disk.files.write('p', '新写的');
      await disk.files.move('p', 'q');
    });
    expect(await disk.rollback()).toEqual({ tree: { p: '命令写的' }, errors: [], conflicts: [] });
  });

  describe('命令在新建的目录里写的一份', () => {
    const inNew = async (body: () => Promise<unknown>) => {
      disk.put('别处/x', 'x');
      await disk.turn(async () => {
        await disk.files.mkdir('d');
        command.write('d/p', '命令写的');
        await body();
      });
    };
    const elsewhere = { '别处/': null, '别处/x': 'x' };

    it('经视图改过，这一轮之后有人又改了：不动，列进冲突', async () => {
      await inNew(() => disk.files.write('d/p', '经视图改的'));
      disk.put('d/p', '主人改的');
      const tree = { ...elsewhere, 'd/': null, 'd/p': '主人改的' };
      expect(await disk.rollback()).toEqual({ tree, errors: [], conflicts: ['d/p'] });
    });

    it.each<[string, () => Promise<unknown>, string[]]>([
      ['经视图改过', () => disk.files.write('d/p', '经视图改的'), ['d/p']],
      ['经视图删掉', () => disk.files.delete('d/p'), ['d/p']],
      ['经视图写成一样的', () => disk.files.write('d/p', '命令写的'), []],
    ])('%s：换回命令写的，写回了才报成恢复了', async (_name, body, restored) => {
      await inNew(body);
      const tree = { ...elsewhere, 'd/': null, 'd/p': '命令写的' };
      expect(await disk.rollback()).toEqual({ tree, errors: [], conflicts: [] });
      expect(disk.restored()).toEqual(restored);
    });

    it('经视图改过，命令又换成指到别处的链接：链接留着，不写到它指到的地方', async () => {
      await inNew(async () => {
        await disk.files.write('d/p', '经视图改的');
        command.rm('d/p');
        symlinkSync('../别处/x', disk.at('d/p'));
      });
      const tree = { ...elsewhere, 'd/': null, 'd/p': '-> ../别处/x' };
      expect(await disk.rollback()).toEqual({ tree, errors: [], conflicts: [] });
    });

    it('经视图改过，目录再整个删掉：放回命令写的', async () => {
      await inNew(async () => {
        await disk.files.write('d/p', '经视图改的');
        await disk.files.delete('d');
      });
      const tree = { ...elsewhere, 'd/': null, 'd/p': '命令写的' };
      expect(await disk.rollback()).toEqual({ tree, errors: [], conflicts: [] });
    });

    it('经视图删掉，那里又新建过一个、移走了：放回那里', async () => {
      await inNew(async () => {
        await disk.files.delete('d/p');
        await disk.files.write('d/p', '新写的');
        await disk.files.move('d/p', 'd/q');
      });
      const tree = { ...elsewhere, 'd/': null, 'd/p': '命令写的' };
      expect(await disk.rollback()).toEqual({ tree, errors: [], conflicts: [] });
    });

    it('经视图删掉，命令又把目录换成指到别处的链接：不写到别处，如实报', async () => {
      await inNew(async () => {
        await disk.files.delete('d/p');
        command.rm('d');
        symlinkSync('别处', disk.at('d'));
      });
      expect(await disk.rollback()).toEqual({ tree: { ...elsewhere, d: '-> 别处' }, errors: ['d/p'], conflicts: [] });
    });
  });

  it.each<[string, (files: Files) => Promise<unknown>, string]>([
    ['文件', files => files.write('a', '新写的'), 'big'],
    ['目录', files => files.mkdir('a'), 'd'],
  ])('新建的%s被命令删掉，原有的移到那里：移回去，不当成新建的删掉', async (_name, create, from) => {
    putAll({ big: BIG, 'd/x': BIG });
    await restored(async () => {
      await create(disk.files);
      command.rm('a');
      await disk.files.move(from, 'a');
    });
  });

  it('删掉的空目录建回来，报成恢复了', async () => {
    mkdirSync(disk.at('d'));
    await disk.turn(() => disk.files.rmdir('d'));
    expect(await disk.rollback()).toEqual({ tree: { 'd/': null }, errors: [], conflicts: [] });
    expect(disk.restored()).toEqual(['d']);
  });

  it('没被命令动过的文件原路移回，不重写', async () => {
    disk.put('a.txt', 'a0');
    utimesSync(disk.at('a.txt'), 1000, 1000);
    await disk.turn(() => disk.files.move('a.txt', 'b.txt'));
    expect(await disk.rollback()).toEqual({ tree: { 'a.txt': 'a0' }, errors: [], conflicts: [] });
    expect(statSync(disk.at('a.txt')).mtimeMs).toBe(1_000_000);
    expect(disk.restored()).toEqual(['a.txt']);
  });

  it('文件移走之后，命令把它换成了空目录：原处写回备份，空目录删掉', async () => {
    for (const to of ['b', 'A']) {
      disk.put('a', 'a0');
      await disk.turn(async () => {
        await disk.files.move('a', to);
        command.rm(to);
        mkdirSync(disk.at(to));
      });
      expect(await disk.rollback()).toEqual({ tree: { a: 'a0' }, errors: [], conflicts: [] });
    }
  });

  it('文件移走之后，命令把它换成了装着东西的目录：原处写回备份，目录留着', async () => {
    disk.put('a', 'a0');
    await disk.turn(async () => {
      await disk.files.move('a', 'b');
      command.rm('b');
      command.write('b/built', '命令建的');
    });
    expect(await disk.rollback()).toEqual({
      tree: { a: 'a0', 'b/': null, 'b/built': '命令建的' },
      errors: [],
      conflicts: [],
    });
  });

  it('新建的移走之后被命令删掉：没有要移回的，不报错，也不报成复原了', async () => {
    await disk.turn(async () => {
      await disk.files.mkdir('d');
      await disk.files.move('d', 'e');
      await disk.files.write('small', 's');
      await disk.files.move('small', 'small2');
      // 超过备份上限的
      await disk.files.write('big', 'x'.repeat(2000));
      await disk.files.move('big', 'big2');
      for (const path of ['e', 'small2', 'big2']) command.rm(path);
    });
    expect(await disk.rollback()).toEqual({ tree: {}, errors: [], conflicts: [] });
    expect(disk.restored()).toEqual([]);
  });

  it.each<[string, () => Promise<unknown>]>([
    ['建了一个目录', () => disk.files.mkdir('e')],
    ['写了一个文件', () => disk.files.write('e', '新的')],
  ])('新建的目录移走之后被命令删掉，又在那里%s：没有要移回的，不报错', async (_name, again) => {
    await disk.turn(async () => {
      await disk.files.mkdir('d');
      await disk.files.move('d', 'e');
      command.rm('e');
      await again();
    });
    expect(await disk.rollback()).toEqual({ tree: {}, errors: [], conflicts: [] });
  });

  it('新建的目录移走之后，命令在原处又建了一个：删掉新建的，命令的不动', async () => {
    await disk.turn(async () => {
      await disk.files.mkdir('d');
      await disk.files.move('d', 'e');
      command.write('d/built', '命令建的');
    });
    expect(await disk.rollback()).toEqual({
      tree: { 'd/': null, 'd/built': '命令建的' },
      errors: [],
      conflicts: [],
    });
  });

  it('新建的目录移走之后，命令把它原来的上级换成了文件：删掉新建的，命令的不动', async () => {
    await disk.turn(async () => {
      await disk.files.write('tmp/out/report', '写的');
      await disk.files.move('tmp/out', 'dist');
      command.rm('tmp');
      command.write('tmp', '命令写的');
    });
    expect(await disk.rollback()).toEqual({
      tree: { tmp: '命令写的' },
      errors: [],
      conflicts: [],
    });
  });

  it.each<[string, () => Promise<unknown>, string[]?, Tree?]>([
    ['没再改过', async () => {}],
    ['移走之后改过里面的一个文件', () => disk.files.write('e/x', 'x1'), ['d'], { 'd/': null, 'd/x': 'x0' }],
    ['移走之后又移了一次', () => disk.files.move('e', 'f')],
    [
      '命令删掉之后又往那里写了一个',
      () => {
        command.rm('e');
        return disk.files.write('e/z', 'z');
      },
    ],
    [
      '又有文件移进去、移走',
      async () => {
        command.write('a', 'a0');
        await disk.files.move('a', 'e/a');
        await disk.files.move('e/a', 'b');
      },
      ['d'],
      { a: 'a0' },
    ],
  ])('原有的目录移走之后被命令删掉，没有备份（%s）：如实报，写得回的照样写回', async (_name, then, errors = [
    'd',
  ], tree = {}) => {
    disk.put('d/x', 'x0');
    disk.put('d/y', 'y0');
    await disk.turn(async () => {
      await disk.files.move('d', 'e');
      await then();
      for (const path of ['e', 'f']) if (existsSync(disk.at(path))) command.rm(path);
    });
    expect(await disk.rollback()).toEqual({ tree, errors, conflicts: [] });
    expect(disk.restored()).not.toContain('d');
  });

  it('目录移走两次，命令占了半路上的位置：直接回到这一轮之前的路径，命令的不动', async () => {
    disk.put('d/x', 'x0');
    disk.put('d/y', 'y0');
    await disk.turn(async () => {
      await disk.files.move('d', 'e');
      await disk.files.write('e/x', 'x1');
      await disk.files.move('e', 'f');
      command.write('e/built', '命令建的');
    });
    expect(await disk.rollback()).toEqual({
      tree: { 'd/': null, 'd/x': 'x0', 'd/y': 'y0', 'e/': null, 'e/built': '命令建的' },
      errors: [],
      conflicts: [],
    });
    expect(disk.restored().sort()).toEqual(['d', 'd/x']);
  });

  it('这一轮建的改过名再删掉：没有要回来的，不报错', async () => {
    await disk.turn(async () => {
      await disk.files.write('out/a', 'a1');
      // 超过备份上限的
      await disk.files.write('out/big', 'x'.repeat(2000));
      await disk.files.move('out', 'dist');
      await disk.files.write('dist/big', 'y'.repeat(2000));
      await disk.files.delete('dist');
    });
    expect(await disk.rollback()).toEqual({ tree: {}, errors: [], conflicts: [] });
  });

  it('命令把新建的文件换成了装着东西的目录：不删里面的', async () => {
    await disk.turn(async () => {
      await disk.files.write('out', '先写成文件');
      command.rm('out');
      command.write('out/built', '命令建的');
    });
    expect(await disk.rollback()).toEqual({
      tree: { 'out/': null, 'out/built': '命令建的' },
      errors: [],
      conflicts: [],
    });
  });
});

describe.skipIf(process.platform === 'win32')('权限位也回到这一轮之前', () => {
  const put = (path: string, content: string, bits: number) => {
    disk.put(path, content);
    chmodSync(disk.at(path), bits);
  };

  it('改过的可执行文件，命令换上另一份：仍可执行，撤销回到命令那一份的', async () => {
    put('run.sh', 's0', 0o755);
    await disk.turn(async () => {
      await disk.files.write('run.sh', 's1');
      put('new', '命令写的', 0o644);
      command.move('new', 'run.sh');
    });
    expect(await disk.rollback()).toEqual({ tree: { 'run.sh': 's0' }, errors: [], conflicts: [] });
    expect(mode('run.sh')).toBe('755');
    expect(await disk.undo()).toEqual({ tree: { 'run.sh': '命令写的' }, errors: [], conflicts: [] });
    expect(mode('run.sh')).toBe('644');
  });

  it.each<[string, (files: Files) => Promise<unknown>, string]>([
    ['移走，命令在原处生成一份', files => files.move('.env', '.env.bak'), '命令写的'],
    ['删掉，命令重建了内容相同的一份', files => files.delete('.env'), 'e0'],
  ])('只有自己读得到的文件%s', async (_name, change, rebuilt) => {
    put('.env', 'e0', 0o600);
    await disk.turn(async () => {
      await change(disk.files);
      put('.env', rebuilt, 0o644);
    });
    expect(await disk.rollback()).toEqual({ tree: { '.env': 'e0' }, errors: [], conflicts: [] });
    expect(mode('.env')).toBe('600');
  });

  it('命令在这一轮里改了权限位的', async () => {
    put('run.sh', 's0', 0o644);
    await disk.turn(async () => {
      await disk.files.write('run.sh', 's1');
      chmodSync(disk.at('run.sh'), 0o755);
    });
    expect(await disk.rollback()).toEqual({ tree: { 'run.sh': 's0' }, errors: [], conflicts: [] });
    expect(mode('run.sh')).toBe('644');
  });

  it('两个互换名字，命令改了其中一个的权限位', async () => {
    put('a', 'a0', 0o600);
    put('b', 'b0', 0o644);
    await restored(async () => {
      await disk.files.move('a', 't');
      await disk.files.move('b', 'a');
      await disk.files.move('t', 'b');
      chmodSync(disk.at('b'), 0o666);
    });
  });

  it('移走再在原处写新的，命令改了移走的那份的权限位', async () => {
    put('run.sh', 's0', 0o755);
    await restored(async () => {
      await disk.files.move('run.sh', 'run.sh.bak');
      await disk.files.write('run.sh', '新的');
      chmodSync(disk.at('run.sh.bak'), 0o400);
    });
  });

  it('大文件移走，命令改了它的权限位：没有备份，如实报', async () => {
    put('big', BIG, 0o755);
    await disk.turn(async () => {
      await disk.files.move('big', 'moved');
      chmodSync(disk.at('moved'), 0o600);
    });
    expect(await disk.rollback()).toEqual({ tree: { big: BIG }, errors: ['big'], conflicts: [] });
  });

  it('移走的目录，命令改了它的权限位：移得回去，权限位回不去，如实报', async () => {
    disk.put('d/x', 'x0');
    await disk.turn(async () => {
      await disk.files.move('d', 'e');
      chmodSync(disk.at('e'), 0o700);
    });
    expect(await disk.rollback()).toEqual({ tree: { 'd/': null, 'd/x': 'x0' }, errors: ['d'], conflicts: [] });
    expect(mode('d')).toBe('700');
  });

  it('命令放的目录移走之后，命令又改了它的权限位：不撤命令的，不报', async () => {
    await disk.turn(async () => {
      await disk.files.mkdir('n');
      command.write('n/d/x', 'x0');
      await disk.files.move('n/d', 'e');
      chmodSync(disk.at('e'), 0o700);
    });
    expect(await disk.rollback()).toEqual({ tree: { 'e/': null, 'e/x': 'x0' }, errors: [], conflicts: [] });
  });

  it('清空的目录由新建的顶替，里面留着命令放的：建不回原来的权限位，如实报', async () => {
    put('e/x', 'x0', 0o600);
    chmodSync(disk.at('e'), 0o700);
    await disk.turn(async () => {
      await disk.files.move('e/x', 'x');
      await disk.files.rmdir('e');
      await disk.files.mkdir('e');
      disk.put('e/built', '命令写的');
    });
    const tree = { 'e/': null, 'e/built': '命令写的', 'e/x': 'x0' };
    expect(await disk.rollback()).toEqual({ tree, errors: ['e'], conflicts: [] });
  });

  it('清空的目录由新建的顶替，里面留着命令放的，这一轮之后有人改了它的权限位：照后来的', async () => {
    put('e/x', 'x0', 0o600);
    await disk.turn(async () => {
      await disk.files.move('e/x', 'x');
      await disk.files.rmdir('e');
      await disk.files.mkdir('e');
      disk.put('e/built', '命令写的');
    });
    chmodSync(disk.at('e'), 0o700);
    expect(await disk.rollback()).toMatchObject({ errors: [], conflicts: [] });
    expect([mode('e'), mode('e/x')]).toEqual(['700', '600']);
  });

  it('新建的目录与里面的文件命令改了权限位：回滚删掉之后，撤销照那时的建回来', async () => {
    await restored(async () => {
      await disk.files.write('keys/id', '新写的');
      chmodSync(disk.at('keys/id'), 0o600);
      chmodSync(disk.at('keys'), 0o700);
    });
  });

  it('原有的目录搬空删掉，里面再建一个同名的：照原来的建回来', async () => {
    put('keys/id', 'k0', 0o600);
    chmodSync(disk.at('keys'), 0o700);
    await restored(async () => {
      await disk.files.delete('keys/id');
      await disk.files.rmdir('keys');
      await disk.files.write('keys/new', '新建的');
    });
  });

  it.each<[string, () => Promise<unknown>]>([
    [
      '目录改名、搬空、删掉',
      async () => {
        await disk.files.move('d', 'e');
        await disk.files.move('e/big', 'big');
        await disk.files.move('e/x', 'x');
        await disk.files.rmdir('e');
      },
    ],
    [
      '目录搬空删掉，命令建了一个',
      async () => {
        await disk.files.move('d/big', 'big');
        await disk.files.move('d/x', 'x');
        await disk.files.rmdir('d');
        mkdirSync(disk.at('d'));
      },
    ],
    [
      '新建的目录命令改了权限位，移东西进去再改名',
      async () => {
        await disk.files.mkdir('n');
        chmodSync(disk.at('n'), 0o700);
        await disk.files.move('d/x', 'n/x');
        await disk.files.move('n', 'm');
      },
    ],
  ])('%s：目录的权限位也回去', async (_name, body) => {
    putAll({ 'd/big': BIG, 'd/x': 'x0' });
    chmodSync(disk.at('d'), 0o700);
    await restored(body);
  });

  it('改过再移走、命令在原处放了一份的，这一轮之后有人改了移走的那份的权限位：写回原处时照后来的', async () => {
    put('run.sh', 's0', 0o644);
    await disk.turn(async () => {
      await disk.files.write('run.sh', 's1');
      await disk.files.move('run.sh', 'moved');
      put('run.sh', '命令写的', 0o600);
    });
    chmodSync(disk.at('moved'), 0o755);
    expect(await disk.rollback()).toEqual({ tree: { 'run.sh': 's0' }, errors: [], conflicts: [] });
    expect(mode('run.sh')).toBe('755');
  });

  it.each<[string, (files: Files) => Promise<unknown>, string, string]>([
    ['改过', files => files.write('run.sh', 's1'), 'run.sh', 'run.sh'],
    ['移走', files => files.move('run.sh', 'moved'), 'moved', 'run.sh'],
    [
      '改过再移走',
      async files => {
        await files.write('run.sh', 's1');
        await files.move('run.sh', 'moved');
      },
      'moved',
      'run.sh',
    ],
    [
      '改过、随目录移走',
      async files => {
        await files.write('d/run.sh', 's1');
        await files.move('d', 'e');
      },
      'e/run.sh',
      'd/run.sh',
    ],
  ])('%s的，这一轮之后有人改了权限位：内容照样回去，权限位照后来的', async (_name, change, at, home) => {
    put(home, 's0', 0o644);
    const tree = disk.tree();
    await disk.turn(() => change(disk.files));
    chmodSync(disk.at(at), 0o755);
    expect(await disk.rollback()).toEqual({ tree, errors: [], conflicts: [] });
    expect(mode(home)).toBe('755');
    // 回滚之后又改了的，撤销时也照后来的
    chmodSync(disk.at(home), 0o700);
    expect(await disk.undo()).toMatchObject({ errors: [], conflicts: [] });
    expect(mode(at)).toBe('700');
  });
});

describe('命令动过、没有备份的如实报，别的照样回去', () => {
  const GONE = '移走之后已经不在了，没有备份，回不来';
  const CHANGED = '移走之后又改过，没有备份，回不到原样';
  const LARGE = '文件过大 (1200 > 1024)';
  /** 命令放在别的东西原处的大文件：备份不了，不盖掉 */
  const TAKEN = `${BIG}，命令写的`;

  it.each<[string, Record<string, string>, (files: Files) => Promise<unknown>, Tree, Record<string, string>]>([
    [
      '大文件移走之后命令改了它',
      { big: BIG },
      async files => {
        await files.move('big', 'big2');
        command.append('big2', '，命令加的');
      },
      { big: `${BIG}，命令加的` },
      { big: CHANGED },
    ],
    [
      '大文件移走之后经视图覆写',
      { big: BIG },
      async files => {
        await files.move('big', 'big2');
        await files.write('big2', '覆写的');
      },
      { big: '覆写的' },
      { big: LARGE },
    ],
    [
      '大文件移走之后命令换成了空目录，经视图删掉',
      { big: BIG },
      async files => {
        await files.move('big', 'big2');
        command.rm('big2');
        mkdirSync(disk.at('big2'));
        await files.rmdir('big2');
      },
      {},
      { big: GONE },
    ],
    [
      '目录移走、命令删掉，在那里新建的目录里命令又放了东西',
      { 'd/x': 'x0' },
      async files => {
        await files.move('d', 'e');
        command.rm('e');
        await files.mkdir('e');
        command.write('e/built', '命令写的');
      },
      { 'e/': null, 'e/built': '命令写的' },
      { d: GONE },
    ],
    [
      '目录移进新建的目录、命令删掉，空了的那个再经视图删掉',
      { 'd/x': 'x0' },
      async files => {
        await files.move('d', 'e/d');
        command.rm('e/d');
        await files.rmdir('e');
      },
      {},
      { d: GONE },
    ],
    [
      '大文件移走之后命令换了一份一样大的',
      { big: BIG },
      async files => {
        await files.move('big', 'big2');
        command.write('big2', '小'.repeat(400));
        utimesSync(disk.at('big2'), 1000, 1000);
      },
      { big: '小'.repeat(400) },
      { big: CHANGED },
    ],
    [
      '目录移走之后命令把它换成了文件',
      { 'd/x': 'x0' },
      async files => {
        await files.move('d', 'e');
        command.rm('e');
        command.write('e', '命令写的');
      },
      { e: '命令写的' },
      { d: GONE },
    ],
    [
      '目录移走、命令删掉，别的目录移到同一处',
      { 'd/x': 'x0', 'old/x': 'x1' },
      async files => {
        await files.move('d', 'e');
        command.rm('e');
        await files.move('old', 'e');
      },
      { 'old/': null, 'old/x': 'x1' },
      { d: GONE },
    ],
    [
      '命令把原有的目录移进新建的目录，经视图删掉',
      { 'old/x': 'x0' },
      async files => {
        await files.mkdir('trash');
        command.move('old', 'trash/old');
        await files.delete('trash/old');
      },
      {},
      { 'trash/old': '未快照（目录或读取失败）' },
    ],
    [
      '命令在新建的目录里放了大文件，经视图覆写',
      {},
      async files => {
        await files.mkdir('out');
        command.write('out/data', BIG);
        await files.write('out/data', '覆写的');
      },
      { 'out/': null, 'out/data': '覆写的' },
      { 'out/data': LARGE },
    ],
    [
      '命令在新建的目录里放了大文件，经视图删掉',
      {},
      async files => {
        await files.mkdir('out');
        command.write('out/data', BIG);
        await files.delete('out/data');
      },
      {},
      { 'out/data': LARGE },
    ],
  ])('%s', async (_name, before, body, tree, errors) => {
    putAll(before);
    await disk.chat('t1', () => body(disk.files));
    const done = disk.tree();
    // 连同之后几轮回滚时先预览：预览就说不能执行，什么都不动
    expect(await disk.rollbackFrom('t1', 'code-and-chat')).toMatchObject({ complete: false, tree: done });

    for (const path of Object.keys(done)) rmSync(disk.at(path), { recursive: true, force: true });
    putAll(before);
    await disk.turn(() => body(disk.files));
    expect(await disk.rollback()).toEqual({ tree, errors: Object.keys(errors), conflicts: [] });
    expect(disk.reasons()).toEqual(Object.values(errors));
  });

  it.each<[string, Record<string, string>, (files: Files) => Promise<unknown>, Tree, string]>([
    [
      '大文件移走之后命令在原处写了一份大的',
      { big: BIG, small: 's0' },
      async files => {
        await files.write('small', 's1');
        await files.move('big', 'big2');
        command.write('big', TAKEN);
      },
      { big: TAKEN, big2: BIG, small: 's0' },
      'big',
    ],
    [
      '大文件移出目录、目录再移走，命令在新目录里写了同名的大文件',
      { 'd/x': BIG, 'd/y': 'y0' },
      async files => {
        await files.move('d/x', 'x');
        await files.move('d', 'e');
        command.write('e/x', TAKEN);
      },
      { 'd/': null, 'd/x': TAKEN, 'd/y': 'y0', x: BIG },
      'd/x',
    ],
    [
      '大文件移出目录、目录再移走，命令在目录原处又建了一个、往里面写了：移出的回它原来的路径',
      { 'd/x': BIG, 'd/y': 'y0' },
      async files => {
        await files.move('d/x', 'o');
        await files.move('d', 'e');
        command.write('d/built', '命令写的');
      },
      { 'd/': null, 'd/built': '命令写的', 'd/x': BIG, 'e/': null, 'e/y': 'y0' },
      'd',
    ],
    [
      '目录移走、原处重写一份，命令往里面又写了别的',
      { 'd/x': 'x0' },
      async files => {
        await files.move('d', 'e');
        await files.write('d/x', '重写的');
        command.write('d/built', '命令写的');
      },
      { 'd/': null, 'd/built': '命令写的', 'e/': null, 'e/x': 'x0' },
      'd',
    ],
  ])('东西还在、原处被占了（%s）：能执行，占着的不动，放不回去的如实报，对话留着', async (_name, before, body, tree, taken) => {
    putAll(before);
    await disk.chat('t1', () => body(disk.files));
    expect(await disk.rollbackFrom('t1', 'code-and-chat')).toEqual({
      complete: true,
      tree,
      errors: [taken],
      conflicts: [],
      messages: ['t1'],
    });
    expect(disk.reasons()).toEqual(['原处现在是别的东西，没有盖掉它']);
  });

  it.each<[string, Record<string, string>, (files: Files) => Promise<unknown>, Tree, Record<string, string>?]>([
    ['新建的文件：不当成它删掉', { 'v2/x': 'v2' }, files => files.write('cur/x', '新写的'), { 'v2/x': 'v2' }],
    [
      '新建的空目录',
      { 'v2/x/y': 'v2' },
      async files => {
        await files.mkdir('cur/x');
        rmSync(disk.at('v2/x/y'));
      },
      { 'v2/x/': null },
    ],
    [
      '移进去的文件：原处写回备份',
      { x: 'x0', 'v2/x': 'v2' },
      files => files.move('x', 'cur/x'),
      { 'v2/x': 'v2', x: 'x0' },
    ],
    [
      '移进去的大文件：不当成它移回',
      { x: BIG, 'v2/x': '别的' },
      files => files.move('x', 'cur/x'),
      { 'v2/x': '别的' },
      { x: GONE },
    ],
    [
      '改过的文件：不把原文写到那边',
      { 'cur/x': 'x0', 'v2/x': 'v2' },
      files => files.write('cur/x', 'x1'),
      { 'v2/x': 'v2' },
      { 'cur/x': '上级目录被换成了链接，不经它改到别处' },
    ],
  ])('命令把上级目录换成了指向别处的链接，那边的不动（%s）', async (_name, before, body, tree, errors = {}) => {
    putAll(before);
    await disk.turn(async () => {
      await body(disk.files);
      command.rm('cur');
      symlinkSync('v2', disk.at('cur'));
    });
    expect(await disk.rollback()).toEqual({
      tree: { cur: '-> v2', 'v2/': null, ...tree },
      errors: Object.keys(errors),
      conflicts: [],
    });
    expect(disk.reasons()).toEqual(Object.values(errors));
  });

  it.each<[string, () => Promise<unknown>]>([
    [
      '移走，原处建成目录写文件',
      async () => {
        await disk.files.move('cur', 'old');
        await disk.files.write('cur/x', '新写的');
      },
    ],
    [
      '移到新建又删掉的目录那里',
      async () => {
        await disk.files.write('e/x', '新写的');
        await disk.files.delete('e');
        await disk.files.move('cur', 'e');
      },
    ],
  ])('断掉的链接%s：回得去，撤销也是', async (_name, body) => {
    symlinkSync('没有', disk.at('cur'));
    await restored(body);
  });

  it('链接移走之后命令把它换成了文件：文件不动，如实报', async () => {
    symlinkSync('没有的', disk.at('l'));
    await disk.turn(async () => {
      await disk.files.move('l', 'l2');
      command.rm('l2');
      command.write('l2', '命令写的');
    });
    expect(await disk.rollback()).toEqual({ tree: { l2: '命令写的' }, errors: ['l'], conflicts: [] });
    expect(disk.reasons()).toEqual([GONE]);
  });

  describe('上级目录被命令换成指到别处的链接：指到的那边不动', () => {
    /** 把 d 换成指到 e 的链接 */
    const relink = () => {
      command.rm('d');
      symlinkSync('e', disk.at('d'));
    };
    const LINKED = '上级目录被换成了链接，不经它改到别处';

    it('从那里移走的大文件，不移到那边', async () => {
      putAll({ 'd/x': BIG, 'e/z': 'z0' });
      await disk.turn(async () => {
        await disk.files.move('d/x', 'q');
        relink();
      });
      expect(await disk.rollback()).toEqual({
        tree: { d: '-> e', 'e/': null, 'e/z': 'z0', q: BIG },
        errors: ['d/x'],
        conflicts: [],
      });
      expect(disk.reasons()).toEqual([LINKED]);
    });

    it('移到那里的链接，不拿那边同名的移回来', async () => {
      disk.put('e/l', '别的');
      symlinkSync('v', disk.at('l'));
      await disk.turn(async () => {
        await disk.files.move('l', 'd/l');
        relink();
      });
      expect(await disk.rollback()).toEqual({
        tree: { d: '-> e', 'e/': null, 'e/l': '别的' },
        errors: ['l'],
        conflicts: [],
      });
      expect(disk.reasons()).toEqual(['移走之后已经不在了，没有备份，回不来']);
    });

    it('换成断掉的链接也一样：如实报，不算之后又改过', async () => {
      disk.put('d/x', 'x0');
      await disk.turn(async () => {
        await disk.files.write('d/x', 'x1');
        command.rm('d');
        symlinkSync('没有', disk.at('d'));
      });
      expect(await disk.rollback()).toEqual({ tree: { d: '-> 没有' }, errors: ['d/x'], conflicts: [] });
    });

    it('隔着一级目录的，不在那边建出目录来', async () => {
      putAll({ 'd/s/x': 'x0', 'e/z': 'z0' });
      await disk.turn(async () => {
        await disk.files.delete('d/s/x');
        relink();
      });
      expect(await disk.rollback()).toEqual({
        tree: { d: '-> e', 'e/': null, 'e/z': 'z0' },
        errors: ['d/s/x'],
        conflicts: [],
      });
      expect(disk.reasons()).toEqual([LINKED]);
    });

    it('移到那里的算没有了：之后有人改了那个链接的指向，不算冲突', async () => {
      putAll({ a: 'a0', 'e/a': '别的', 'e2/a': '另一份' });
      await disk.turn(async () => {
        await disk.files.move('a', 'd/a');
        relink();
      });
      rmSync(disk.at('d'));
      symlinkSync('e2', disk.at('d'));
      expect(await disk.rollback()).toEqual({
        tree: { a: 'a0', d: '-> e2', 'e/': null, 'e/a': '别的', 'e2/': null, 'e2/a': '另一份' },
        errors: [],
        conflicts: [],
      });
    });
  });

  it.each<[string, () => Promise<unknown>, string[]]>([
    [
      '删掉、建了同名的',
      async () => {
        await disk.files.move('d', 'e');
        command.rm('e');
      },
      ['d'],
    ],
    [
      '搬空删掉之后，命令建了同名的',
      async () => {
        await disk.files.move('d', 'e');
        await disk.files.move('e/x', 'x');
        await disk.files.rmdir('e');
      },
      [],
    ],
  ])('移走的目录%s：里面命令写的经视图移走，留在移到的地方，不当成原来的', async (_name, body, errors) => {
    disk.put('d/x', 'x0');
    await disk.turn(async () => {
      await body();
      command.write('e/x', '命令写的');
      await disk.files.move('e/x', 'y');
    });
    const { tree, ...reported } = await disk.rollback();
    expect(tree).toEqual({ ...(errors.length ? {} : { 'd/': null, 'd/x': 'x0' }), 'e/': null, y: '命令写的' });
    expect(reported).toEqual({ errors, conflicts: [] });
  });

  it.each<[string, () => void, () => void]>([
    [
      '目录，命令挪到了别处、在原处另建了一个',
      () => disk.put('s/x', 'x0'),
      () => {
        command.move('z', 'far');
        command.write('s/y', '命令写的');
      },
    ],
    [
      '链接，命令改了它的指向',
      () => symlinkSync('目标', disk.at('s')),
      () => {
        // 先建后换：新的一个不会用上原来的编号
        symlinkSync('别处', disk.at('far'));
        renameSync(disk.at('far'), disk.at('z'));
      },
    ],
  ])('移走的%s：如实报它没了，都不动', async (_name, prepare, commandDoes) => {
    prepare();
    await disk.turn(async () => {
      await disk.files.move('s', 'z');
      commandDoes();
    });
    const before = disk.tree();
    expect(await disk.rollback()).toEqual({ tree: before, errors: ['s'], conflicts: [] });
    expect(disk.reasons()).toEqual([GONE]);
  });

  it.each<[string, () => Promise<unknown>, Tree]>([
    ['经视图又改过', () => disk.files.write('b', '她写的'), { a: '她写的' }],
    ['经视图又删掉', () => disk.files.delete('b'), {}],
  ])('大文件移走之后命令把它改小了，%s：没有原内容，如实报，不拿命令改过的当原来的', async (_name, then, tree) => {
    disk.put('a', BIG);
    await disk.turn(async () => {
      await disk.files.move('a', 'b');
      writeFileSync(disk.at('b'), '命令改小的');
      await then();
    });
    expect(await disk.rollback()).toEqual({ tree, errors: ['a'], conflicts: [] });
    expect(disk.reasons()).toEqual([CHANGED]);
  });

  it('大文件覆写成小的又删掉：只报没有备份，不拿她写的当原来的写回', async () => {
    disk.put('a', BIG);
    await disk.turn(async () => {
      await disk.files.write('a', '她写的');
      await disk.files.write('a', '又写的');
      await disk.files.delete('a');
    });
    expect(await disk.rollback()).toEqual({ tree: {}, errors: ['a'], conflicts: [] });
  });

  it('改过里面的再整个删掉的目录：如实报，改过的写回，目录照原来的权限位', async () => {
    putAll({ 'd/x': 'x0', 'd/y': 'y0' });
    chmodSync(disk.at('d'), 0o700);
    await disk.turn(async () => {
      await disk.files.write('d/x', 'x1');
      await disk.files.delete('d');
    });
    expect(await disk.rollback()).toEqual({ tree: { 'd/': null, 'd/x': 'x0' }, errors: ['d'], conflicts: [] });
    expect(mode('d')).toBe('700');
  });

  it('命令写的目录里，经视图改过一个再整个删掉：目录如实报，改过的那个放回命令写的', async () => {
    await disk.turn(async () => {
      putAll({ 'c/p': '命令写的', 'c/q': '也是命令写的' });
      await disk.files.write('c/p', '改过');
      await disk.files.delete('c');
    });
    expect(await disk.rollback()).toEqual({
      tree: { 'c/': null, 'c/p': '命令写的' },
      errors: ['c'],
      conflicts: [],
    });
  });

  it.skipIf(process.platform === 'win32' || process.getuid?.() === 0).each([
    ['放着它的目录', 'd'],
    ['它自己', 'd/x'],
  ])('命令把%s改得读不出：这一轮照样记下，之后读得出了也不动它', async (_name, locked) => {
    putAll({ 'd/x': 'x0', a: 'a0' });
    await disk.turn(async () => {
      await disk.files.write('d/x', 'x1');
      await disk.files.write('a', 'a1');
      chmodSync(disk.at(locked), 0);
    });
    chmodSync(disk.at(locked), 0o755);
    expect(await disk.rollback()).toEqual({
      tree: { a: 'a0', 'd/': null, 'd/x': 'x1' },
      errors: [],
      conflicts: ['d/x'],
    });
  });

  it.skipIf(process.platform === 'win32' || process.getuid?.() === 0)(
    '改过的文件所在的目录，命令改成了进不去的：上级目录照样移得走、改得了别的',
    async () => {
      putAll({ 'd/in/x': 'x0', 'd/y': 'y0' });
      await disk.turn(async () => {
        await disk.files.write('d/in/x', 'x1');
        chmodSync(disk.at('d/in'), 0);
        await disk.files.move('d', 'e');
        await disk.files.write('e/y', 'y1');
      });
      chmodSync(disk.at('e/in'), 0o755);
      expect(await disk.rollback()).toEqual({
        tree: { 'd/': null, 'd/in/': null, 'd/in/x': 'x0', 'd/y': 'y0', 'e/': null, 'e/in/': null, 'e/in/x': 'x1' },
        errors: ['d'],
        conflicts: ['e/in/x'],
      });
    },
  );

  it.skipIf(process.platform === 'win32' || process.getuid?.() === 0)(
    '大文件移进的目录，命令一时改成了进不去的，其间上级目录移走了：还在，移得回去',
    async () => {
      putAll({ big: BIG, 'd/in/x': 'x0' });
      await disk.turn(async () => {
        await disk.files.move('big', 'd/in/big');
        chmodSync(disk.at('d/in'), 0);
        await disk.files.move('d', 'e');
        chmodSync(disk.at('e/in'), 0o755);
      });
      expect(await disk.rollback()).toEqual({
        tree: { big: BIG, 'd/': null, 'd/in/': null, 'd/in/x': 'x0' },
        errors: [],
        conflicts: [],
      });
    },
  );

  it.skipIf(process.platform === 'win32' || process.getuid?.() === 0)(
    '大文件移走之后命令删了它，又把它原来的目录改成了进不去的：那里照样写得了新的，大文件如实报',
    async () => {
      disk.put('d/big', BIG);
      await disk.turn(async () => {
        await disk.files.move('d/big', 'big2');
        command.rm('big2');
        chmodSync(disk.at('d'), 0);
        await disk.files.write('big2', '新写的');
      });
      chmodSync(disk.at('d'), 0o755);
      expect(await disk.rollback()).toEqual({ tree: { 'd/': null }, errors: ['d/big'], conflicts: [] });
      expect(disk.reasons()).toEqual([GONE]);
    },
  );

  it.skipIf(process.platform === 'win32')(
    '目录移到很深的地方，里面改过的文件路径长得读不出了：还能移回来',
    async () => {
      const [a, b, x, y, z] = [...'abxyz'].map(each => each.repeat(200));
      disk.put(`d/${a}/${b}/f`, '原文');
      mkdirSync(disk.at(`${x}/${y}/${z}`), { recursive: true });
      await disk.turn(async () => {
        await disk.files.write(`d/${a}/${b}/f`, '改过');
        await disk.files.move('d', `${x}/${y}/${z}/d`);
        await disk.files.move(`${x}/${y}/${z}/d`, 'd');
      });
      expect(await disk.rollback()).toMatchObject({ errors: [], conflicts: [] });
      expect(readFileSync(disk.at(`d/${a}/${b}/f`), 'utf-8')).toBe('原文');
    },
  );

  it('大文件移走之后命令改了它，原处又被占了：只报一次', async () => {
    disk.put('big', BIG);
    await disk.turn(async () => {
      await disk.files.move('big', 'big2');
      command.append('big2', '，命令加的');
      command.write('big', TAKEN);
    });
    expect(await disk.rollback()).toEqual({
      tree: { big: TAKEN, big2: `${BIG}，命令加的` },
      errors: ['big'],
      conflicts: [],
    });
    expect(disk.reasons()).toEqual([CHANGED]);
  });

  it.each<[string, () => void, string]>([
    ['改了它', () => command.write('big', '命令写的'), '命令写的'],
    ['改了它的权限位', () => chmodSync(disk.at('big'), 0o600), BIG],
  ])('大文件移走之后命令把它移回了原处，又%s：如实报，从这一轮回滚到末尾的预览说不能执行', async (_name, change, content) => {
    disk.put('big', BIG);
    const body = async () => {
      await disk.files.move('big', 'big2');
      command.move('big2', 'big');
      change();
    };
    await disk.turn(body);
    expect(await disk.rollback()).toEqual({ tree: { big: content }, errors: ['big'], conflicts: [] });
    expect([disk.reasons(), disk.restored()]).toEqual([[CHANGED], []]);
    disk.put('big', BIG);
    chmodSync(disk.at('big'), 0o644);
    await disk.chat('t1', body);
    expect(await disk.rollbackFrom('t1', 'code-and-chat')).toMatchObject({ complete: false, messages: ['t1'] });
  });

  it('大文件移走之后命令改了它、修改时间又设了回去：大小不同，如实报', async () => {
    disk.put('big', BIG);
    utimesSync(disk.at('big'), 1000, 1000);
    await disk.turn(async () => {
      await disk.files.move('big', 'big2');
      command.append('big2', '，命令加的');
      utimesSync(disk.at('big2'), 1000, 1000);
    });
    expect((await disk.rollback()).errors).toEqual(['big']);
    expect(disk.reasons()).toEqual([CHANGED]);
  });

  it.each([
    ['一样', 'a0'],
    ['不一样', '别的'],
  ])('文件移走之后命令把它挪开、留了一个指过去的链接（内容%s）：原处写回备份，链接撤掉', async (_name, content) => {
    disk.put('a', 'a0');
    await disk.turn(async () => {
      await disk.files.move('a', 'b');
      command.rm('b');
      command.write('store/b', content);
      symlinkSync('store/b', disk.at('b'));
    });
    expect(await disk.rollback()).toEqual({
      tree: { a: 'a0', 'store/': null, 'store/b': content },
      errors: [],
      conflicts: [],
    });
  });

  it.skipIf(process.platform === 'win32' || process.getuid?.() === 0)(
    '移到的目录之后只读了：有备份的在原处写回，移走的那份与没有备份的如实报',
    async () => {
      putAll({ a: 'a0', big: BIG, 'ro/x': 'x0' });
      await disk.turn(async () => {
        await disk.files.move('a', 'ro/a');
        await disk.files.move('big', 'ro/big');
      });
      chmodSync(disk.at('ro'), 0o555);
      const result = await disk.rollback();
      chmodSync(disk.at('ro'), 0o755);
      expect(result).toEqual({
        tree: { a: 'a0', 'ro/': null, 'ro/a': 'a0', 'ro/big': BIG, 'ro/x': 'x0' },
        errors: ['ro/a', 'big'],
        conflicts: [],
      });
      expect(disk.restored()).toEqual(['a']);
    },
  );

  it.skipIf(process.platform === 'win32' || process.getuid?.() === 0)(
    '新建的目录改名之后删到一半失败：剩下的也删掉',
    async () => {
      await disk.turn(async () => {
        await disk.files.write('out/a', 'a1');
        await disk.files.write('out/ro/b', 'b1');
        await disk.files.move('out', 'dist');
        chmodSync(disk.at('dist/ro'), 0o555);
        await expect(disk.files.delete('dist')).rejects.toThrow('EACCES');
        chmodSync(disk.at('dist/ro'), 0o755);
        await disk.files.write('dist/ro/b', 'b2');
      });
      expect(disk.tree()).toMatchObject({ 'dist/ro/b': 'b2' });
      expect(await disk.rollback()).toEqual({ tree: {}, errors: [], conflicts: [] });
    },
  );

  it.skipIf(process.platform === 'win32' || process.getuid?.() === 0)(
    '原有的目录移进新建的目录，那个目录删到一半失败：剩下的移回，如实报',
    async () => {
      putAll({ 'd/a': 'a0', 'd/ro/b': 'b0' });
      await disk.turn(async () => {
        await disk.files.mkdir('trash');
        await disk.files.move('d', 'trash/d');
        chmodSync(disk.at('trash/d/ro'), 0o555);
        await expect(disk.files.delete('trash')).rejects.toThrow('EACCES');
        chmodSync(disk.at('trash/d/ro'), 0o755);
      });
      expect(await disk.rollback()).toMatchObject({ tree: { 'd/ro/b': 'b0' }, errors: ['d'], conflicts: [] });
      expect(disk.reasons()).toEqual([CHANGED]);
    },
  );

  it.skipIf(process.platform === 'win32' || process.getuid?.() === 0)(
    '大文件移走之后没删成：移得回去，不报',
    async () => {
      putAll({ big: BIG });
      await restored(async () => {
        await disk.files.move('big', 'ro/big');
        chmodSync(disk.at('ro'), 0o555);
        await expect(disk.files.delete('ro/big')).rejects.toThrow('EACCES');
        chmodSync(disk.at('ro'), 0o755);
      });
    },
  );

  it.skipIf(process.platform === 'win32' || process.getuid?.() === 0)(
    '大文件移进一个目录，那个目录没删成，命令把大文件换成了别的：不当成它，如实报',
    async () => {
      disk.put('big', BIG);
      await disk.turn(async () => {
        await disk.files.move('big', 'ro/big');
        chmodSync(disk.at('ro'), 0o555);
        await expect(disk.files.delete('ro')).rejects.toThrow('EACCES');
        chmodSync(disk.at('ro'), 0o755);
        command.write('other', '命令写的');
        command.move('other', 'ro/big');
      });
      expect(await disk.rollback()).toEqual({
        tree: { 'ro/': null, 'ro/big': '命令写的' },
        errors: ['big'],
        conflicts: [],
      });
    },
  );

  it.skipIf(process.platform === 'win32' || process.getuid?.() === 0)(
    '新建又删掉的文件，命令在那里写了一份，目录删到一半失败：命令写的留着',
    async () => {
      await disk.turn(async () => {
        await disk.files.write('out/ro/n', '新写的');
        await disk.files.delete('out/ro/n');
        command.write('out/ro/n', '命令写的');
        chmodSync(disk.at('out/ro'), 0o555);
        await expect(disk.files.delete('out')).rejects.toThrow('EACCES');
        chmodSync(disk.at('out/ro'), 0o755);
      });
      expect(await disk.rollback()).toEqual({
        tree: { 'out/': null, 'out/ro/': null, 'out/ro/n': '命令写的' },
        errors: [],
        conflicts: [],
      });
    },
  );

  it.skipIf(process.platform === 'win32' || process.getuid?.() === 0)(
    '原有的目录移走之后删到一半没删成：移得回去，只报没有备份的删除',
    async () => {
      disk.put('d/x', 'x0');
      disk.put('d/sub/y', 'y0');
      await disk.turn(async () => {
        await disk.files.move('d', 'e');
        chmodSync(disk.at('e/sub'), 0o555);
        await expect(disk.files.delete('e')).rejects.toThrow('EACCES');
        chmodSync(disk.at('e/sub'), 0o755);
        await disk.files.write('e/sub/y', 'y1');
      });
      const tree = { 'd/': null, 'd/sub/': null, 'd/sub/y': 'y0' };
      expect(await disk.rollback()).toEqual({ tree, errors: ['d'], conflicts: [] });
      expect(disk.restored()).toEqual(['d', 'd/sub/y']);
    },
  );
});

describe('这一轮收尾时，转到后台的命令还在动', () => {
  /** 一轮里先移走一个很大的文件再做 change；收尾算它的摘要时，命令做 later */
  const settling = async (change: () => Promise<unknown>, later: () => void) => {
    disk.put('video', '');
    truncateSync(disk.at('video'), 300 * 1024 * 1024);
    let ran: Promise<void> | undefined;
    await disk.turn(async () => {
      await disk.files.move('video', 'movie');
      await change();
      ran = new Promise(resolve => setTimeout(() => resolve(later()), 10));
    });
    await ran;
    rmSync(disk.at('movie'));
  };

  it('删掉改过的文件：照备份写回', async () => {
    disk.put('note', '原文');
    await settling(
      () => disk.files.write('note', '改过'),
      () => command.rm('note'),
    );
    expect(await disk.rollback()).toEqual({ tree: { note: '原文' }, errors: [], conflicts: ['movie'] });
  });

  it.each<[string, () => void, Tree, string]>([
    ['删掉了', () => command.rm('big2'), {}, '移走之后已经不在了，没有备份，回不来'],
    [
      '换成了别的',
      () => {
        command.write('other', '命令写的');
        command.move('other', 'big2');
      },
      { big2: '命令写的' },
      '移走之后已经不在了，没有备份，回不来',
    ],
    [
      '改了',
      () => command.append('big2', '，命令加的'),
      { big: `${BIG}，命令加的` },
      '移走之后又改过，没有备份，回不到原样',
    ],
  ])('把移走的大文件%s：没有备份，如实报', async (_name, later, tree, reason) => {
    disk.put('big', BIG);
    await settling(() => disk.files.move('big', 'big2'), later);
    expect(await disk.rollback()).toEqual({ tree, errors: ['big'], conflicts: ['movie'] });
    expect(disk.reasons()).toEqual([reason]);
  });

  it('把移走的目录挪到命令先前删掉的目录那里：里面新写的删掉', async () => {
    putAll({ 'd/x': 'x0', 'p/k': 'k0' });
    await settling(
      async () => {
        await disk.files.write('p/k', '改过');
        command.rm('p');
        await disk.files.write('d/new', '新写的');
        await disk.files.move('d', 'e');
      },
      () => command.move('e', 'p'),
    );
    expect(await disk.rollback()).toEqual({
      tree: { 'd/': null, 'd/x': 'x0', 'p/': null, 'p/k': 'k0' },
      errors: [],
      conflicts: ['movie'],
    });
  });

  it('把移走的目录移回了原处：新写进去的删掉，移进去的大文件回去', async () => {
    putAll({ 'd/x': 'x0', big: BIG });
    await settling(
      async () => {
        await disk.files.write('d/new', '新写的');
        await disk.files.move('big', 'd/big');
        await disk.files.move('d', 'e');
      },
      () => command.move('e', 'd'),
    );
    expect(await disk.rollback()).toEqual({
      tree: { 'd/': null, 'd/x': 'x0', big: BIG },
      errors: [],
      conflicts: ['movie'],
    });
  });
});

it.each<[string, Record<string, string>, Array<[string, string]>, string, Tree, string]>([
  ['只改了大小写的文件', { log: '原文' }, [['log', 'Log']], 'Log', { Log: '后台写的' }, 'Log'],
  [
    '移到另一样的原处、只差大小写的文件',
    { B: 'b0', c: 'c0' },
    [
      ['B', 'd'],
      ['c', 'b'],
    ],
    'b',
    { b: '后台写的', c: 'c0', d: 'b0' },
    'B',
  ],
])('收尾的哪一刻后台的命令又写了%s：报了没有动的真的没动，没回去的报得出来', async (_name, start, moves, wrote, tree, told) => {
  for (let nth = 1, looks = nth; looks >= nth; nth++) {
    putAll(start);
    if (!existsSync(disk.at(wrote))) return; // 分大小写的卷上是两个文件
    looks = 0;
    let settling = false;
    const write = () => {
      if (settling && ++looks === nth) command.write(wrote, '后台写的');
    };
    await onLook(write, () =>
      disk.turn(async () => {
        for (const [from, to] of moves) await disk.files.move(from, to);
        settling = true;
      }),
    );
    const { errors, conflicts, ...after } = await disk.rollback();
    if (conflicts.length > 0) {
      expect(after, `第 ${nth} 次看之前写的`).toEqual({ tree });
      expect([...errors, ...conflicts]).toContain(told);
    }
    for (const path of Object.keys(disk.tree())) command.rm(path);
  }
});

describe('收尾看磁盘的每一次之前，后台的命令动一步', () => {
  const clear = () => {
    for (const path of Object.keys(disk.tree())) rmSync(disk.at(path), { recursive: true, force: true });
  };
  const many = ['src/1', 'src/2', 'src/3', 'src/4'];

  it.each<[string, Record<string, string>, (files: Files) => Promise<unknown>, () => void, string[]?]>([
    ['移走的目录删掉', { 'd/x': 'x0' }, files => files.move('d', 'e'), () => command.rm('e')],
    ['移走的目录改名', { 'd/x': 'x0' }, files => files.move('d', 'e'), () => command.move('e', 'f'), ['x0']],
    [
      '移走的大文件挪回原处，盖掉那里新写的',
      { big: BIG },
      async files => {
        await files.move('big', 'bak');
        await files.write('big', '新写的');
      },
      () => command.move('bak', 'big'),
      [BIG],
    ],
    [
      '移走的大文件盖掉另一个新写的，这一轮还改过几个文件',
      { big: BIG, ...Object.fromEntries(many.map(path => [path, path])) },
      async files => {
        await files.write('n', '新写的');
        for (const path of many) await files.write(path, '改过');
        await files.move('big', 'bak');
      },
      () => command.move('bak', 'n'),
      [BIG],
    ],
    [
      '移走的目录与新建的目录互换，两边有同名的文件',
      { 'kept/x': BIG },
      async files => {
        await files.move('kept', 'k');
        await files.write('d/x', '新写的');
      },
      () => {
        command.move('k', 't');
        command.move('d', 'k');
        command.move('t', 'd');
      },
      [BIG],
    ],
    [
      '移进新建的一层的目录提上来，顶替那一层',
      { 'src/f': 'f0' },
      files => files.move('src', 'p/q'),
      () => {
        command.move('p/q', 't');
        command.rm('p');
        command.move('t', 'p');
      },
    ],
    [
      '移走的目录套进同名的一层',
      { 'src/a/f': 'f0' },
      async files => {
        await files.move('src', 'x');
        await files.write('x/a/f', '改过');
      },
      () => {
        mkdirSync(disk.at('t'));
        command.move('x', 't/a');
        command.move('t', 'x');
      },
    ],
    [
      '移走的目录套进同名的几层，当中一层与它里面改过名的一个同名',
      { 'src/m/q/f': 'f0' },
      async files => {
        await files.move('src', 'x');
        await files.move('x/m', 'x/d');
        await files.write('x/d/q/f', '改过');
      },
      () => {
        command.move('x', 't');
        mkdirSync(disk.at('x/d'), { recursive: true });
        command.move('t', 'x/d/q');
      },
    ],
  ])('%s：都回去，或者报出来，没有备份的原有内容都在', async (_name, start, body, step, kept = []) => {
    const wrong: Array<{ k: number; tree: Tree }> = [];
    for (let k = 1, stepped = true; stepped; k++) {
      clear();
      putAll(start);
      let looks = -Infinity;
      stepped = false;
      await onLook(
        () => {
          if (++looks !== k) return;
          stepped = true;
          step();
        },
        () =>
          disk.turn(async () => {
            await body(disk.files);
            looks = 0;
          }),
      );
      const recorded = await disk.recorded();
      const { tree, errors, conflicts } = await disk.rollback();
      const back = Object.entries(start).every(([path, content]) => tree[path] === content);
      const safe = kept.every(content => Object.values(tree).includes(content));
      if (!recorded || !safe || (!back && errors.length + conflicts.length === 0)) wrong.push({ k, tree });
    }
    expect(wrong).toEqual([]);
  });

  /** 跑一轮 body，收尾时看第 k 次之前跑 step(k)；交回收尾一共看了几次 */
  async function settling(body: (files: Files) => Promise<unknown>, step: (k: number) => void = () => {}) {
    let looks = -Infinity;
    await onLook(
      () => ++looks > 0 && step(looks),
      () =>
        disk.turn(async () => {
          await body(disk.files);
          looks = 0;
        }),
    );
    return looks;
  }

  it('没有备份的原有大文件一直在记着的几处之一：不报没了', async () => {
    const gone: number[] = [];
    for (let k = 1, last = k; k <= last; k++) {
      clear();
      putAll({ big: BIG, ...Object.fromEntries(many.map(path => [path, path])) });
      last = await settling(
        async files => {
          await files.write('n', '新写的');
          for (const path of many) await files.write(path, '改过');
          await files.move('big', 'bak');
        },
        look => look === k && command.move('bak', 'n'),
      );
      if ((await disk.rollback()).errors.length > 0) gone.push(k);
    }
    expect(gone).toEqual([]);
  });

  it.each<[string, () => void]>([
    [
      '换成大小、时间与权限位都一样的另一个',
      () => {
        disk.put('t', '命令');
        utimesSync(disk.at('t'), 9, 9);
        chmodSync(disk.at('t'), 0o640);
        command.move('t', 'f');
      },
    ],
    [
      '就地改写成一样大的',
      () => {
        disk.put('f', '命令');
        utimesSync(disk.at('f'), 1, 1);
      },
    ],
    [
      '改短了，时间改回去',
      () => {
        disk.put('f', '');
        utimesSync(disk.at('f'), 9, 9);
      },
    ],
    ['改了权限位', () => chmodSync(disk.at('f'), 0o600)],
  ])('改过的文件，看过一趟之后命令%s：算这一轮里的，照样写回', async (_name, step) => {
    disk.put('f', 'f0');
    chmodSync(disk.at('f'), 0o640);
    const start = seen();
    await settling(
      async files => {
        await files.write('f', '改过');
        utimesSync(disk.at('f'), 9, 9);
      },
      look => look === 2 && step(),
    );
    expect({ ...(await disk.rollback()), ...seen() }).toEqual({ ...start, errors: [], conflicts: [] });
  });

  it('命令不动的看两趟；命令只往移走的目录里添东西的也是；命令一直在改的看五趟为止', async () => {
    const write = (files: Files) => files.write('n', '新写的');
    expect(await settling(write)).toBe(2);
    expect(await settling(write, k => command.write('n', '写'.repeat(k)))).toBe(5);
    disk.put('d/x', 'x0');
    const move = (files: Files) => files.move('d', 'e');
    const still = await settling(move);
    command.move('e', 'd');
    expect(await settling(move, k => disk.put(`e/${k}`, '命令放的'))).toBe(still);
  });

  it.each<[string, (files: Files) => Promise<unknown>]>([
    [
      '里面新建的比它先记下',
      async files => {
        await files.write('d/new', '新写的');
        await files.write('n/y', '新写的');
        await files.move('d', 'e');
        command.rm('n');
        command.move('e', 'n');
      },
    ],
    [
      '挪到另一样的原处，从它里面一层层移出来的也挪回它里面',
      async files => {
        await files.move('d', 'e');
        await files.move('e/sub', 's');
        await files.move('s/deep', 't');
        await files.move('p', 'q');
        command.move('e', 'p');
        command.move('s', 'p/sub');
        command.move('t', 'p/sub/deep');
      },
    ],
  ])('命令挪走了移走的目录（%s）：一趟就都找着，各处仍只看两次', async (_name, body) => {
    putAll({ 'd/sub/deep/x': 'x0', 'd/y': 'y0', 'p/z': 'z0' });
    const start = disk.tree();
    const looks = new Map<string, number>();
    await reading(
      files => ({
        lstat: at => {
          looks.set(at, (looks.get(at) ?? 0) + 1);
          return files.lstat(at);
        },
      }),
      () =>
        disk.turn(async () => {
          await body(disk.files);
          looks.clear();
        }),
    );
    expect(Math.max(...looks.values())).toBe(2);
    expect(await disk.rollback()).toEqual({ tree: start, errors: [], conflicts: [] });
  });

  it('没有移走过东西的一轮：改一个文件只看它自己，改之前、改完各一次，收尾时每个只读一遍', async () => {
    putAll(Object.fromEntries(many.map(path => [`a/b/c/${path}`, path])));
    let looks = 0;
    let reads = 0;
    await reading(
      files => ({
        lstat: at => {
          looks++;
          return files.lstat(at);
        },
        createReadStream: at => {
          reads++;
          return files.createReadStream(at);
        },
      }),
      () =>
        disk.turn(async () => {
          for (const path of many) await disk.files.write(`a/b/c/${path}`, '改过');
          expect(looks).toBe(many.length * 2);
          reads = 0;
        }),
    );
    expect(reads).toBe(many.length);
  });

  it('收尾看到没有备份的改了大小写，随即又被挪走：报出来', async () => {
    const wrong: number[] = [];
    for (let k = 1, last = k; k <= last; k++) {
      clear();
      disk.put('big', BIG);
      last = await settling(
        async files => {
          await files.write('n', '新写的');
          await files.move('big', 'bak');
        },
        look => {
          command.write('n', '写'.repeat(look));
          if (look === k) command.move('bak', 'BAK');
          if (look === k + 1) command.move('BAK', 'zz');
        },
      );
      const { tree, errors, conflicts } = await disk.rollback();
      if (tree.big !== BIG && ![...errors, ...conflicts].some(path => path !== 'n')) wrong.push(k);
    }
    expect(wrong).toEqual([]);
  });
});

describe('命令把移走的目录挪到这一轮记着的另一处', () => {
  it('从它里面移出来的也挪回它里面：两样都回去', async () => {
    putAll({ 'd/sub/x': 'x0', 'd/y': 'y0' });
    const start = disk.tree();
    await disk.turn(async () => {
      await disk.files.move('d', 'e');
      await disk.files.move('e/sub', 's');
      await disk.files.mkdir('n');
      command.rm('n');
      command.move('e', 'n');
      command.move('s', 'n/sub');
    });
    expect(await disk.rollback()).toEqual({ tree: start, errors: [], conflicts: [] });
  });

  it('又把一个没有备份的盖到它里面新建的那里：各回各的原处', async () => {
    putAll({ 'd/x': 'x0', big: BIG });
    const start = disk.tree();
    await disk.turn(async () => {
      await disk.files.write('d/new', '新写的');
      await disk.files.move('d', 'e');
      await disk.files.move('big', 's');
      await disk.files.mkdir('n');
      command.rm('n');
      command.move('e', 'n');
      command.move('s', 'n/new');
    });
    expect(await disk.rollback()).toEqual({ tree: start, errors: [], conflicts: [] });
  });

  it('它里面新建的比它先记下：照样删', async () => {
    disk.put('d/x', 'x0');
    const start = disk.tree();
    await disk.turn(async () => {
      await disk.files.write('d/new', '新写的');
      await disk.files.write('n/y', '新写的');
      await disk.files.move('d', 'e');
      command.rm('n');
      command.move('e', 'n');
    });
    expect(await disk.rollback()).toEqual({ tree: start, errors: [], conflicts: [] });
  });
});

describe('没有备份的移走，命令把它挪到别处，再经视图移回原处', () => {
  it.each<[string, () => void]>([
    ['目录', () => disk.put('src/x', 'x0')],
    ['大文件', () => disk.put('src', BIG)],
    ['断着的链接', () => symlinkSync('没有的', disk.at('src'))],
  ])('%s：已经在原处，不动', async (_name, make) => {
    make();
    disk.put('backup/keep', 'k');
    const start = disk.tree();
    await disk.turn(async () => {
      await disk.files.move('src', 'old');
      command.move('old', 'backup/old');
      await disk.files.move('backup/old', 'src');
    });
    expect(await disk.rollback()).toEqual({ tree: start, errors: [], conflicts: [] });
    expect(disk.restored()).toEqual([]);
  });

  it('其间在它里面写过：里面的写回', async () => {
    putAll({ 'src/x': 'x0', 'src/y/z': 'z0' });
    const start = disk.tree();
    await disk.turn(async () => {
      await disk.files.move('src', 'old');
      command.move('old', 'backup');
      await disk.files.write('backup/x', '改过');
      await disk.files.write('backup/y/new', '新写的');
      await disk.files.move('backup', 'src');
      await disk.files.write('src/y/z', '改过');
    });
    expect(await disk.rollback()).toEqual({ tree: start, errors: [], conflicts: [] });
  });

  it('命令把目录移回原处，又换掉里面没有备份的一样：换进去的不动', async () => {
    putAll({ 'src/x': 'x0', 'dir/y': 'y0' });
    await disk.turn(async () => {
      await disk.files.move('src', 'old');
      await disk.files.move('dir', 'old/dir');
      command.move('old', 'src');
      command.rm('src/dir');
      disk.put('src/dir/z', '命令放的');
      await disk.files.write('old/dir', '新写的');
    });
    expect(await disk.rollback()).toEqual({
      tree: { 'src/': null, 'src/dir/': null, 'src/dir/z': '命令放的', 'src/x': 'x0' },
      errors: ['dir'],
      conflicts: [],
    });
  });

  it('没有移回：从挪到的地方回到原处', async () => {
    putAll({ 'src/x': 'x0', 'backup/keep': 'k' });
    const start = disk.tree();
    await disk.turn(async () => {
      await disk.files.move('src', 'old');
      command.move('old', 'backup/old');
      await disk.files.write('backup/old/x', '改过');
    });
    expect(await disk.rollback()).toEqual({ tree: start, errors: [], conflicts: [] });
  });

  it('挪到的地方，原来在那里的这一轮里移走了：各回各的原处', async () => {
    putAll({ 'src/x': 'x0', 'backup/keep': 'k' });
    const start = disk.tree();
    await disk.turn(async () => {
      await disk.files.move('src', 'old');
      await disk.files.move('backup', 'kept');
      command.move('old', 'backup');
      await disk.files.write('backup/x', '改过');
    });
    expect(await disk.rollback()).toEqual({ tree: start, errors: [], conflicts: [] });
  });

  it('它先前移到的地方又写了别的，再经视图动到它：照样回去', async () => {
    disk.put('src', BIG);
    await disk.turn(async () => {
      await disk.files.move('src', 'old');
      command.move('old', 'backup');
      await disk.files.write('old', '新写的');
      await disk.files.move('backup', 'kept');
    });
    expect(await disk.rollback()).toEqual({ tree: { src: BIG }, errors: [], conflicts: [] });
  });

  it('同一个大文件的另一个名字不当成它', async () => {
    disk.put('a', BIG);
    linkSync(disk.at('a'), disk.at('b'));
    await disk.turn(async () => {
      await disk.files.move('a', 'x');
      await disk.files.move('b', 'y');
    });
    expect(await disk.rollback()).toEqual({ tree: { a: BIG, b: BIG }, errors: [], conflicts: [] });
  });
});

describe('命令把没有备份的挪到记着别的的地方：各回各的，或如实报', () => {
  type Step = () => Promise<unknown>;
  const { write, move, mkdir } = {
    write: (path: string, data: string) => disk.files.write(path, data),
    move: (from: string, to: string) => disk.files.move(from, to),
    mkdir: (path: string) => disk.files.mkdir(path),
  };
  /** 命令把每一个换到下一个的名字上，最后一个换到第一个的 */
  const rotate = (...paths: string[]) => {
    const last = paths.at(-1)!;
    command.move(last, 'spare');
    for (let n = paths.length - 2; n >= 0; n--) command.move(paths[n], paths[n + 1]);
    command.move('spare', paths[0]);
  };

  it.each<[string, Record<string, string>, Step]>([
    [
      '两个目录里都改过，一个改名后被命令换到另一个的位置，再经视图移走',
      { 'a/x': 'a0', 'b/x': 'b0' },
      async () => {
        await write('b/x', '改过');
        await write('a/x', '改过');
        await move('a', 'd');
        command.rm('b');
        command.move('d', 'b');
        await move('b', 'c');
      },
    ],
    [
      '大文件盖到改过的文件上，再经视图移走',
      { b: 'b0', big: BIG },
      async () => {
        await write('b', '改过');
        await move('big', 'big2');
        command.move('big2', 'b');
        await move('b', 'c');
      },
    ],
    [
      '大文件盖到改过的文件上',
      { b: 'b0', big: BIG },
      async () => {
        await write('b', '改过');
        await move('big', 'big2');
        command.move('big2', 'b');
      },
    ],
    [
      '大文件盖到新建的文件上，再经视图移走',
      { big: BIG },
      async () => {
        await write('n', '新写的');
        await move('big', 'big2');
        command.move('big2', 'n');
        await move('n', 'm');
      },
    ],
    [
      '命令挪走的目录里删掉改过的一个，别的大文件经视图移到那里',
      { 'src/x': 'x0', 'src/y': 'y0', other: BIG },
      async () => {
        await write('src/x', '改过');
        await move('src', 'old');
        command.move('old', 'backup');
        command.rm('backup/x');
        await move('other', 'backup/x');
      },
    ],
    [
      '大文件移走、原处新写一份，命令把它盖回原处',
      { data: BIG },
      async () => {
        await move('data', 'data.bak');
        await write('data', '新写的');
        command.move('data.bak', 'data');
      },
    ],
    [
      '大文件移走、别的文件移到它的原处，命令把它盖回原处',
      { data: BIG, small: 's0' },
      async () => {
        await move('data', 'data.bak');
        await move('small', 'data');
        command.move('data.bak', 'data');
      },
    ],
    [
      '目录移走、原处新写一份，命令删掉新的、把它移回原处',
      { 'src/x': 'x0', 'src/y': 'y0' },
      async () => {
        await move('src', 'src.bak');
        await write('src/x', '新写的');
        command.rm('src');
        command.move('src.bak', 'src');
      },
    ],
    [
      '目录移走、原处新写一份，命令删掉新的、把它移回原处，再经视图改里面的',
      { 'src/x': 'x0', 'src/y': 'y0' },
      async () => {
        await move('src', 'src.bak');
        await write('src/x', '新写的');
        command.rm('src');
        command.move('src.bak', 'src');
        await write('src/x', '改过');
      },
    ],
    [
      '两个大文件互换名字，命令又换回来，再经视图移走一个',
      { a: BIG, b: `${BIG}乙` },
      async () => {
        await move('a', 't');
        await move('b', 'a');
        await move('t', 'b');
        command.move('a', 't');
        command.move('b', 'a');
        command.move('t', 'b');
        await move('a', 'z');
      },
    ],
    [
      '两个目录互换名字，里面都新建过，命令又换回来，再经视图移走一个',
      { 'a/x': 'a0', 'b/x': 'b0' },
      async () => {
        await move('a', 't');
        await move('b', 'a');
        await move('t', 'b');
        await write('a/new', '新写的');
        await write('b/new', '新写的');
        command.move('a', 't');
        command.move('b', 'a');
        command.move('t', 'b');
        await move('a', 'z');
      },
    ],
    [
      '连同里面的删掉的目录那里，命令放上了移走的',
      { 'd/x': 'x0', big: BIG },
      async () => {
        await disk.files.delete('d/x');
        await disk.files.rmdir('d');
        await move('big', 'x');
        command.move('x', 'd');
      },
    ],
    [
      '目录移走、再移没做成，命令把它移回原处',
      { 'src/x': 'x0' },
      async () => {
        await move('src', 'old');
        await expect(move('old', 'old/v1')).rejects.toThrow();
        command.move('old', 'src');
      },
    ],
    [
      '移走的目录，命令拿它换掉里面改过文件的另一个',
      { 'next/app': BIG, 'next/page': 'n0', 'site/app': 's0' },
      async () => {
        await write('site/app', '改过');
        await move('next', 'staging');
        command.rm('site');
        command.move('staging', 'site');
      },
    ],
    [
      '移走的目录，命令拿它换掉里面改过文件的另一个，再经视图改里面的',
      { 'next/app': BIG, 'next/page': 'n0', 'site/app': 's0' },
      async () => {
        await write('site/app', '改过');
        await move('next', 'staging');
        command.rm('site');
        command.move('staging', 'site');
        await write('site/page', '改过');
        await write('site/new', '新写的');
      },
    ],
    [
      '大文件盖到改过的文件上，它先前移到的名字又经视图用了一次',
      { big: BIG, small: 's0', conf: 'c0' },
      async () => {
        await write('conf', '改过');
        await move('big', 'tmp');
        command.move('tmp', 'conf');
        await move('small', 'tmp');
      },
    ],
    [
      '目录盖到改过里面的目录上，它先前移到的名字又经视图建了一次，它里面先前改过、新建过、删过',
      { 'a/x': 'a0', 'a/big': BIG, 'a/sub/x': 'a1', 'd/x': 'd0' },
      async () => {
        await write('d/x', '改过');
        await move('a', 'e');
        await write('e/x', '改过');
        await write('e/new', '新写的');
        await disk.files.delete('e/sub/x');
        await disk.files.rmdir('e/sub');
        command.rm('d');
        command.move('e', 'd');
        await write('e/y', '新写的');
        await write('e/new', '新写的');
      },
    ],
    [
      '目录被命令挪走两次，中间认出来过，又在它里面新建过',
      { 'a/x': 'a0' },
      async () => {
        await move('a', 'e');
        command.move('e', 'd');
        await write('e/y', '新写的');
        await write('d/new', '新写的');
        command.move('d', 'g');
        await move('g', 'h');
      },
    ],
    [
      '大文件挪走之后它的名字给了别的，命令又把它挪回那个名字',
      { big: BIG, small: 's0' },
      async () => {
        await move('big', 'tmp');
        command.move('tmp', 'k');
        await move('small', 'tmp');
        command.move('k', 'tmp');
      },
    ],
    [
      '移走的目录，命令拿它换掉另一个，里面没有先前改过的那一级',
      { 'p/q/x': 'p0', 'a/k': 'a0' },
      async () => {
        await write('p/q/x', '改过');
        await move('a', 't');
        command.rm('p');
        command.move('t', 'p');
      },
    ],
    [
      '目录被命令挪走，里面的大文件先被找到、又经视图移走，目录随后才找到',
      { 'a/big': BIG, 'a/x': 'a0' },
      async () => {
        await move('a/big', 'a/k');
        await move('a', 'e');
        command.move('e/k', 'z');
        command.move('e', 'g');
        await mkdir('e');
        await move('z', 'y');
        await write('g/x', '改过');
      },
    ],
    [
      '里面改过文件的目录被命令删掉，再经视图把另一个移到那里',
      { 'd/x': 'd0', 'e/x': 'e0' },
      async () => {
        await write('d/x', '改过');
        command.rm('d');
        await move('e', 'd');
      },
    ],
    [
      '目录被挪走，它先前移到的名字下又新写了一个，命令再把它挪进来换掉新写的',
      { 'b/x': 'b0', 'b/y': 'b1' },
      async () => {
        await write('b/y', '改过');
        await move('b', 's');
        command.move('s', 'e');
        await write('s/x', '新写的');
        command.rm('s/x');
        command.move('e', 's/x');
      },
    ],
    [
      '文件移进一个目录，它原来的上级被命令删掉，那个目录再经视图移到那里：文件正好在原处，目录要回去',
      { 'a/x': 'a0', 'b/k': 'b0' },
      async () => {
        await move('a/x', 'b/x');
        await move('b', 'd');
        command.rm('a');
        await move('d', 'a');
      },
    ],
    [
      '里面的目录移出来，原来放着它的目录再移进它里面',
      { 'x/d/k': 'k0', 'x/f': 'f0' },
      async () => {
        await move('x', 'y');
        await move('y/d', 'q');
        await move('y', 'q/y');
      },
    ],
    [
      '里面改过的目录移走，命令把它移回原处，再经视图移出里面深处的一个',
      { 'z/sub/a': 'a0', 'z/sub/b': 'b0', 'q/k': 'k0' },
      async () => {
        await move('q', 'q2');
        await write('z/sub/a', '改过');
        await move('z', 'y');
        command.move('y', 'z');
        await move('z/sub/b', 'out');
      },
    ],
    [
      '大文件盖到移走的文件的原处',
      { big: BIG, conf: 'c0' },
      async () => {
        await move('conf', 'conf.bak');
        await move('big', 'tmp');
        command.move('tmp', 'conf');
      },
    ],
    [
      '移走的目录盖到改过里面的目录上，大文件又盖到它里面改过的文件上',
      { 'a/y': 'a0', 'd/x': 'd0', big: BIG },
      async () => {
        await write('a/y', '改过');
        await write('d/x', '改过');
        await move('a', 'e');
        await move('big', 'tmp');
        command.rm('d');
        command.move('e', 'd');
        command.move('tmp', 'd/y');
      },
    ],
    [
      '移走的目录盖到改过里面的目录上，大文件又挪到它里面，再经视图移出来',
      { 'a/y': 'a0', 'd/x': 'd0', big: BIG },
      async () => {
        await write('d/x', '改过');
        await move('a', 'e');
        await move('big', 'tmp');
        command.rm('d');
        command.move('e', 'd');
        command.move('tmp', 'd/x');
        await move('d/x', 'out');
      },
    ],
    [
      '命令把目录挪走，再经视图移回它先前移到的地方',
      { 'src/x': 'x0', 'backup/keep': 'k' },
      async () => {
        await move('src', 'old');
        command.move('old', 'backup/old');
        await move('backup/old', 'old');
      },
    ],
    [
      '命令把目录挪进经视图新建的目录，再在里面改',
      { 'src/x': 'x0' },
      async () => {
        await move('src', 'old');
        await mkdir('backup');
        command.move('old', 'backup/old');
        await write('backup/old/x', '改过');
      },
    ],
    [
      '目录移走，命令改名又改回来，每次之后都改里面的一个',
      { 'a/x': 'x0', 'a/y': 'y0', 'a/z': 'z0' },
      async () => {
        await move('a', 'e');
        await write('e/x', '改过');
        command.move('e', 'g');
        await write('g/y', '改过');
        command.move('g', 'e');
        await write('e/z', '改过');
      },
    ],
    [
      '目录移走，命令改名，同时改里面的一个、新建一个、移出一个大文件',
      { 'a/x': 'x0', 'a/big': BIG },
      async () => {
        await move('a', 'e');
        command.move('e', 'g');
        await Promise.all([write('g/x', '改过'), write('g/new', '新写的'), move('g/big', 'kept')]);
      },
    ],
    [
      '目录移走、里面新写过，命令改名，旧名字上又建了一个、再移走',
      { 'src/x': 'x0' },
      async () => {
        await move('src', 'old');
        await write('old/new', '新写的');
        command.move('old', 'backup');
        await mkdir('old');
        await move('old', 'old2');
        await write('backup/x', '改过');
      },
    ],
    [
      '大文件移进移走的目录，命令给目录改名，旧名字上又建了一个、再移走',
      { 'a/k': 'k0', big: BIG },
      async () => {
        await move('a', 'e');
        await move('big', 'e/x');
        command.move('e', 'g');
        await mkdir('e');
        await move('e', 'h');
        await write('g/k', '改过');
      },
    ],
    [
      '移走的目录与里面的大文件，命令各改了名，大文件经视图移进旧名字上新建的，再动到目录',
      { 'a/big': BIG, 'a/x': 'x0' },
      async () => {
        await move('a', 'e');
        await move('e/big', 'e/b2');
        command.move('e/b2', 'z');
        command.move('e', 'g');
        await mkdir('e');
        await move('z', 'e/y');
        await write('g/x', '改过');
      },
    ],
    [
      '大文件移进移走的目录，命令把另一个盖到它上面、又把目录挪到删掉的文件那里：找到目录之后再在它里面找',
      { p: 'p0', 'd/k': 'k0', x: `${BIG}x`, 'e2/k': 'k1' },
      async () => {
        await write('p', '改过');
        await mkdir('d/in');
        await move('x', 'k/x');
        await write('d/y', '新写的');
        await move('d', 'e');
        command.rm('e/y');
        command.move('k/x', 'e/y');
        command.rm('p');
        command.move('e', 'p');
      },
    ],
    [
      '改过的命令删掉，另一个改过的移到那里',
      { n: 'n0', x: 'x0' },
      async () => {
        await write('n', '改过');
        await write('x', '改过');
        command.rm('n');
        await move('x', 'n');
      },
    ],
    [
      '三个大文件移走，命令轮换它们的名字',
      { 'a/1': `${BIG}1`, 'a/2': `${BIG}2`, 'a/3': `${BIG}3` },
      async () => {
        for (const name of ['1', '2', '3']) await move(`a/${name}`, `b/${name}`);
        rotate('b/1', 'b/2', 'b/3');
      },
    ],
    [
      '三个目录移走，命令轮换它们的名字',
      { 'x/k': 'x0', 'y/k': 'y0', 'z/k': 'z0' },
      async () => {
        for (const name of ['x', 'y', 'z']) await move(name, `b/${name}`);
        rotate('b/x', 'b/y', 'b/z');
      },
    ],
  ])('%s', async (_name, start, body) => {
    putAll(start);
    const before = disk.tree();
    await disk.turn(body);
    expect(await disk.rollback()).toEqual({ tree: before, errors: [], conflicts: [] });
  });

  it('移走的目录，命令拿它换掉另一个，里面仍是先前改过文件的那一级：各回各的，命令放进去的留着', async () => {
    putAll({ 'p/q/x': 'p0', 'a/k': 'a0' });
    await disk.turn(async () => {
      await move('a', 't');
      await write('p/q/x', '改过');
      command.move('p/q', 't/q');
      command.rm('p');
      command.move('t', 'p');
    });
    expect(await disk.rollback()).toEqual({
      tree: { 'a/': null, 'a/k': 'a0', 'a/q/': null, 'a/q/x': '改过', 'p/': null, 'p/q/': null, 'p/q/x': 'p0' },
      errors: [],
      conflicts: [],
    });
  });

  it('原有的空目录移走，原处新建的命令删掉，换一种大小写再建：原有的回到原处', async () => {
    mkdirSync(disk.at('logs'));
    await disk.turn(async () => {
      await move('logs', 'old');
      await mkdir('logs');
      command.rm('logs');
      await mkdir('Logs');
    });
    expect(await disk.rollback()).toEqual({ tree: { 'logs/': null }, errors: [], conflicts: [] });
  });

  it('删掉的，命令写回一份、经视图改过，命令又换成空目录：回到原文，不是命令写的那份', async () => {
    disk.put('out', '原文');
    await disk.turn(async () => {
      await disk.files.delete('out');
      command.write('out', '命令写的');
      await write('out', '改过');
      command.rm('out');
      mkdirSync(disk.at('out'));
    });
    expect(await disk.rollback()).toEqual({ tree: { out: '原文' }, errors: [], conflicts: [] });
  });

  it.each<[string, Record<string, string>, Step, Tree]>([
    [
      '目录压成同名的文件，命令又拆成目录',
      { 'conf/main': 'm0' },
      async () => {
        await move('conf', 'conf.old');
        await move('conf.old/main', 'conf');
        command.rm('conf');
        command.write('conf/a', '命令写的');
      },
      { 'conf/': null, 'conf/main': 'm0', 'T/': null, 'T/a': '命令写的' },
    ],
    [
      '两个文件互换名字，命令把一个换成装着大文件的目录',
      { a: 'a0', b: 'b0', 'kept/big': BIG },
      async () => {
        await move('a', 't');
        await move('b', 'a');
        await move('t', 'b');
        command.rm('b');
        command.move('kept', 'b');
      },
      { a: 'a0', b: 'b0', 'T/': null, 'T/big': BIG },
    ],
  ])('%s，挪开之后放不回去：都写回，命令放的在哪如实报', async (_name, start, body, tree) => {
    putAll(start);
    await disk.turn(body);
    const done = disk.tree();
    const { errors, ...rest } = await disk.rollback();
    // 挪开的地方用的是文件工具的临时文件名：macOS 上沙箱里的命令碰不得
    expect(errors).toEqual([expect.stringMatching(/^\.aalis-[-\w]+\.tmp$/)]);
    const named = Object.entries(rest.tree).map(([path, content]) => [path.replace(errors[0], 'T'), content]);
    expect({ ...rest, tree: Object.fromEntries(named) }).toEqual({ tree, conflicts: [] });
    expect(await disk.undo()).toEqual({ tree: done, errors: [], conflicts: [] });
  });

  it.each<[string, () => void]>([
    ['空目录', () => mkdirSync(disk.at('b'))],
    ['断着的链接', () => symlinkSync('没有的', disk.at('b'))],
  ])('两个文件互换名字，命令把一个换成%s：都写回，换上的撤掉', async (_name, put) => {
    putAll({ a: 'a0', b: 'b0' });
    const start = disk.tree();
    await disk.turn(async () => {
      await move('a', 't');
      await move('b', 'a');
      await move('t', 'b');
      command.rm('b');
      put();
    });
    expect(await disk.rollback()).toEqual({ tree: start, errors: [], conflicts: [] });
  });

  it('删掉的空目录那里移来一个文件，命令换成装着东西的目录：文件写回原处，空目录就用命令建的', async () => {
    mkdirSync(disk.at('p'));
    disk.put('x', 'x0');
    await disk.turn(async () => {
      await disk.files.rmdir('p');
      await move('x', 'p');
      command.rm('p');
      command.write('p/z', '命令写的');
    });
    expect(await disk.rollback()).toEqual({
      tree: { 'p/': null, 'p/z': '命令写的', x: 'x0' },
      errors: [],
      conflicts: [],
    });
  });

  it('命令给移走的大文件另起了一个名字，经视图连目录删掉之后：剩下的那个算命令的，大文件如实报', async () => {
    putAll({ big: BIG });
    await disk.turn(async () => {
      await move('big', 'd/x');
      linkSync(disk.at('d/x'), disk.at('e'));
      await disk.files.delete('d');
      await move('e', 'f');
    });
    expect(await disk.rollback()).toEqual({ tree: { e: BIG }, errors: ['big'], conflicts: [] });
  });

  it('移走的目录，命令挪进放着它原处的目录里，那个目录再经视图移走：回到原处', async () => {
    putAll({ 'a/s/t/x': 'x0' });
    const before = disk.tree();
    await disk.turn(async () => {
      await move('a/s/t', 's');
      command.rm('a/s');
      command.move('s', 'a/s');
      await move('a', 's');
    });
    expect(await disk.rollback()).toEqual({ tree: before, errors: [], conflicts: [] });
  });

  it('目录里没备份就盖掉的，目录挪走又找回来之后照样如实报', async () => {
    putAll({ 'a/big': BIG, 'd/x': 'd0' });
    await disk.turn(async () => {
      await write('d/x', '改过');
      await move('a', 'e');
      await write('e/big', '小的');
      command.rm('d');
      command.move('e', 'd');
      await write('e/y', '新写的');
    });
    expect(await disk.rollback()).toEqual({
      tree: { 'a/': null, 'a/big': '小的', 'd/': null, 'd/x': 'd0' },
      errors: ['a/big'],
      conflicts: [],
    });
  });

  it.each<[string, Record<string, string>, Step, Tree, string[]?]>([
    [
      '改过的换成了空目录，再经视图移走：改过的写回，命令建的目录留在移到的位置',
      { x: 'x0' },
      async () => {
        await write('x', '改过');
        command.rm('x');
        mkdirSync(disk.at('x'));
        await move('x', 'y');
      },
      { x: 'x0', 'y/': null },
    ],
    [
      '大文件盖到改过的上、经视图移走，原处命令又写了一份、经视图移走：命令写的留在移到的位置',
      { b: 'b0', big: BIG },
      async () => {
        await write('b', '改过');
        await move('big', 'big2');
        command.move('big2', 'b');
        await move('b', 'c');
        command.write('b', '命令写的');
        await move('b', 'q');
      },
      { b: 'b0', big: BIG, q: '命令写的' },
    ],
    [
      '里层的目录移到外层的位置，命令把它换成自己的：命令的不动，外层照样回去',
      { 'p/q/k': 'k0', 'p/q/d/z': 'z0' },
      async () => {
        await move('p/q/d', 't');
        await move('p/q', 'u');
        await disk.files.rmdir('p');
        await move('t', 'p');
        command.rm('p');
        command.write('p/c', '命令写的');
      },
      { 'p/': null, 'p/c': '命令写的', 'p/q/': null, 'p/q/k': 'k0' },
      ['p/q/d'],
    ],
    [
      '新建的目录删掉，命令在原处又建了一个、经视图往里写、再移走：写的删掉，目录留在移到的位置',
      {},
      async () => {
        await mkdir('d');
        await disk.files.rmdir('d');
        mkdirSync(disk.at('d'));
        await write('d/x', '新写的');
        await move('d', 'e');
      },
      { 'e/': null },
    ],
    [
      '命令放的经视图删掉，别的移到那里：各回各的',
      { o: 'o0' },
      async () => {
        await mkdir('d');
        command.write('d/p', '命令写的');
        await disk.files.delete('d/p');
        await move('o', 'd/p');
      },
      { 'd/': null, 'd/p': '命令写的', o: 'o0' },
    ],
    [
      '两个名字的大文件，都移过，命令删掉一个：剩下的回它自己的原处',
      { a: BIG },
      async () => {
        linkSync(disk.at('a'), disk.at('b'));
        await move('a', 'x');
        await move('b', 'a');
        command.rm('x');
      },
      { b: BIG },
      ['a'],
    ],
    [
      '大文件移走，命令在原处给它另起一个名字、经视图移走：那一个算命令放的',
      { big: BIG },
      async () => {
        await move('big', 'x');
        linkSync(disk.at('x'), disk.at('big'));
        await move('big', 'y');
      },
      { big: BIG, y: BIG },
    ],
  ])('命令动过之后，各条各归各的：%s', async (_name, start, body, tree, errors = []) => {
    putAll(start);
    await disk.turn(body);
    expect(await disk.rollback()).toEqual({ tree, errors, conflicts: [] });
  });

  it('大文件盖到改过的上，经视图再改：改过的写回，大文件报的是没有备份就改了', async () => {
    putAll({ b: 'b0', big: BIG });
    await disk.turn(async () => {
      await write('b', '改过');
      await move('big', 'big2');
      command.move('big2', 'b');
      await write('b', '又改过');
    });
    expect(await disk.rollback()).toEqual({ tree: { b: 'b0', big: '又改过' }, errors: ['big'], conflicts: [] });
    expect(disk.reasons()).toEqual(['文件过大 (1200 > 1024)']);
  });

  it('移走的目录命令改了名，又在旧名字上照抄一份，两份都改过：原有的回去，抄的换回命令写的', async () => {
    putAll({ 'a/x': 'x0', 'a/y': 'y0' });
    await disk.turn(async () => {
      await move('a', 'e');
      await write('e/x', '改一');
      command.move('e', 'g');
      command.write('e/x', '命令写的');
      await write('e/x', '改二');
      await write('g/y', '改过');
    });
    expect(await disk.rollback()).toEqual({
      tree: { 'a/': null, 'a/x': 'x0', 'a/y': 'y0', 'e/': null, 'e/x': '命令写的' },
      errors: [],
      conflicts: [],
    });
  });

  it('命令往移走的目录里放的一份改过，目录又被命令改名、旧名字上另建了一个：随目录回去，换回命令写的', async () => {
    disk.put('a/k', 'k0');
    await disk.turn(async () => {
      await move('a', 'e');
      command.write('e/c', '命令写的');
      await write('e/c', '改过');
      command.move('e', 'g');
      await mkdir('e');
      await write('g/k', '改过');
    });
    expect(await disk.rollback()).toEqual({
      tree: { 'a/': null, 'a/c': '命令写的', 'a/k': 'k0' },
      errors: [],
      conflicts: [],
    });
  });

  it('三个大文件移走，命令删掉第一个、后面的往前补：只报删掉的那一个', async () => {
    putAll({ 'a/1': `${BIG}1`, 'a/2': `${BIG}2`, 'a/3': `${BIG}3` });
    await disk.turn(async () => {
      for (const name of ['1', '2', '3']) await move(`a/${name}`, `b/${name}`);
      command.move('b/2', 'b/1');
      command.move('b/3', 'b/2');
    });
    expect(await disk.rollback()).toEqual({
      tree: { 'a/': null, 'a/2': `${BIG}2`, 'a/3': `${BIG}3` },
      errors: ['a/1'],
      conflicts: [],
    });
  });

  it('没做成的移动不算动过：命令之后给它改的名字不归回滚管，里面改过的写回', async () => {
    putAll({ 'src/x': 'x0', 'src/n': 'n0' });
    await disk.turn(async () => {
      await expect(move('src', 'src/v1')).rejects.toThrow();
      command.move('src', 'lib');
      await write('src/n', '新写的');
      await write('lib/x', '改过');
    });
    expect(await disk.rollback()).toEqual({
      tree: { 'lib/': null, 'lib/n': 'n0', 'lib/x': 'x0' },
      errors: [],
      conflicts: [],
    });
  });

  it('目录里改过再移走，命令把它移回原处、又在移到的地方另建了同名的：原处的写回，命令建的留着', async () => {
    disk.put('src/x', 'x0');
    await disk.turn(async () => {
      await write('src/x', '改过');
      await move('src', 'old');
      command.move('old', 'src');
      command.write('old/x', '命令写的');
    });
    expect(await disk.rollback()).toEqual({
      tree: { 'old/': null, 'old/x': '命令写的', 'src/': null, 'src/x': 'x0' },
      errors: [],
      conflicts: [],
    });
  });

  it('同一个大文件的两个名字：一批里同时移走的各回各的；命令删掉一个的，另一个不当成它', async () => {
    for (let n = 0; n < 10; n++) {
      disk.put('a', BIG);
      linkSync(disk.at('a'), disk.at('b'));
      await disk.turn(() => Promise.all([move('a', 'x'), move('b', 'y')]));
      expect(await disk.rollback()).toEqual({ tree: { a: BIG, b: BIG }, errors: [], conflicts: [] });
      command.rm('a');
      command.rm('b');
    }
    disk.put('a', BIG);
    linkSync(disk.at('a'), disk.at('b'));
    await disk.turn(async () => {
      await move('a', 'x');
      command.rm('x');
      await move('b', 'y');
    });
    expect(await disk.rollback()).toEqual({ tree: { b: BIG }, errors: ['a'], conflicts: [] });
    // 移走之后命令另起了一个名字
    await disk.turn(async () => {
      await move('b', 'x');
      linkSync(disk.at('x'), disk.at('c'));
      await move('c', 'd');
    });
    expect(await disk.rollback()).toEqual({ tree: { b: BIG, c: BIG }, errors: [], conflicts: [] });
    // 移走之后命令另起了一个名字，经视图删掉的不当成另一个
    await disk.turn(async () => {
      await move('b', 'x');
      linkSync(disk.at('x'), disk.at('e'));
      await disk.files.delete('x');
      await move('e', 'f');
    });
    expect(await disk.rollback()).toEqual({ tree: { c: BIG, e: BIG }, errors: ['b'], conflicts: [] });
    command.move('e', 'b');
    // 移走、原处新写一份，命令把它盖回原处
    await disk.turn(async () => {
      await move('b', 'x');
      await write('b', '新写的');
      command.move('x', 'b');
    });
    expect(await disk.rollback()).toEqual({ tree: { b: BIG, c: BIG }, errors: [], conflicts: [] });
  });

  it.each<[string, Record<string, string>, (files: Files) => Promise<unknown>]>([
    [
      '两个都改过',
      { 'lib/x': '外层原文', 'lib/src/x': '里层原文' },
      async files => {
        await files.write('pkg/x', '外层改过');
        await files.write('pkg/src/x', '里层改过');
      },
    ],
    ['只改过里层的', { 'lib/x': '外层原文', 'lib/src/x': '里层原文' }, files => files.write('pkg/src/x', '里层改过')],
    [
      '里层的是新建的，外层的没动过',
      { 'lib/x': '外层原文', 'lib/src/a': 'a0' },
      files => files.write('pkg/src/x', '新建的'),
    ],
    [
      '里层的是新建的，外层的没动过、超过备份上限',
      { 'lib/x': BIG, 'lib/src/a': 'a0' },
      files => files.write('pkg/src/x', '新建的'),
    ],
  ])('目录移走，命令把它套进同名的一层里，里外两层有同名的文件（%s）：各回各的', async (_name, start, body) => {
    putAll(start);
    const before = disk.tree();
    await disk.turn(async () => {
      await disk.files.move('lib', 'pkg');
      await body(disk.files);
      command.move('pkg', 't');
      mkdirSync(disk.at('pkg'));
      command.move('t', 'pkg/src');
    });
    const done = disk.tree();
    // 命令建的那一层留着
    expect(await disk.rollback()).toEqual({ tree: { ...before, 'pkg/': null }, errors: [], conflicts: [] });
    expect(await disk.undo()).toEqual({ tree: done, errors: [], conflicts: [] });
  });

  it('移走的目录里再改文件，每深一级至多多看一次磁盘', async () => {
    const looks: number[] = [];
    let count = 0;
    await onLook(
      () => count++,
      async () => {
        for (const dir of ['p/1', 'q/1/2/3/4/5/6/7/8']) {
          putAll({ [`${dir}/a`]: 'a0', [`${dir}/b`]: 'b0' });
          await disk.turn(async () => {
            const moved = dir.replace(/^./, 'moved-$&');
            await move(dir[0], moved.split('/')[0]);
            await write(`${moved}/a`, '改过');
            count = 0;
            await write(`${moved}/b`, '改过');
            looks.push(count);
          });
        }
      },
    );
    expect(looks[1] - looks[0]).toBe('2/3/4/5/6/7/8'.split('/').length);
  });

  it('一个大文件的两个名字都移走过，删掉一个之后命令把另一个移回原处：留下的照样认得', async () => {
    disk.put('a', BIG);
    linkSync(disk.at('a'), disk.at('b'));
    await disk.turn(async () => {
      await move('a', 'x');
      await move('b', 'y');
      await disk.files.delete('x');
      command.move('y', 'b');
    });
    expect(await disk.rollback()).toEqual({ tree: { b: BIG }, errors: ['a'], conflicts: [] });
  });

  it('新建的文件被命令换成目录，往里新建一个，再把这个目录改名：里面新建的删掉，目录是命令的、留着', async () => {
    disk.put('big', BIG);
    await disk.turn(async () => {
      await move('big', 'big2');
      await write('d', '新建的');
      command.rm('d');
      mkdirSync(disk.at('d'));
      await write('d/x', '新建的');
      await move('d', 'e');
    });
    expect(await disk.rollback()).toEqual({ tree: { big: BIG, 'e/': null }, errors: [], conflicts: [] });
  });

  it('整个删过一个目录之后，改别的文件看磁盘的次数与没删过的一样', async () => {
    putAll({ 'gone/x': 'x0', 'p/q/r/a': 'a0', 'p/q/r/b': 'b0' });
    const looks: number[] = [];
    let count = 0;
    const counted = async (path: string) => {
      count = 0;
      await write(path, '改过');
      looks.push(count);
    };
    await onLook(
      () => count++,
      () =>
        disk.turn(async () => {
          await counted('p/q/r/a');
          await disk.files.delete('gone');
          await counted('p/q/r/b');
        }),
    );
    expect(looks[1]).toBe(looks[0]);
  });

  // 有的文件系统把删掉的一样的编号马上给下一个新建的。本机的卷不这样，交给检查点的编号换一下。建立时间也由用例给：临时目录所在的卷
  // 可能不记它（内存盘），记的也可能走得慢，挨着建的两个是同一刻
  const idOf = (path: string) => {
    const { dev, ino } = lstatSync(disk.at(path));
    return `${dev}:${ino}`;
  };
  /** 跑一轮 body，numbers 里的编号交给检查点时换成对应的，用上旧编号的那一个建得晚。born：卷上记不记建立时间 */
  const renumbered = (numbers: Map<string, string>, born: boolean, body: () => Promise<unknown>) =>
    reading(
      files => ({
        lstat: async at => {
          const item = await files.lstat(at);
          const was = numbers.get(item.id);
          return { ...item, id: was ?? item.id, birthtime: born && was ? '2' : '1' };
        },
      }),
      () => disk.turn(body),
    );

  it.each<[string, boolean, Record<string, string>, string, () => void, [string, string], Tree]>([
    [
      '文件',
      true,
      { big: BIG, config: 'c0' },
      'config',
      () => {
        command.rm('config');
        disk.put('config', '命令重写的');
      },
      ['config', '改过'],
      { config: '命令重写的' },
    ],
    [
      '目录',
      true,
      { 'big/x': 'x0' },
      'cache',
      () => disk.put('cache/y', 'y0'),
      ['cache/y', '改过'],
      { 'cache/': null, 'cache/y': 'y0' },
    ],
    [
      '卷上不记建立时间，种类不同',
      false,
      { 'big/x': 'x0' },
      'config',
      () => disk.put('config', '命令写的'),
      ['config', '改过'],
      { config: '命令写的' },
    ],
  ])('命令删掉移走的，新建的用上了它的编号：不当成它（%s）', async (_name, born, start, made, make, change, tree) => {
    putAll(start);
    const numbers = new Map<string, string>();
    await renumbered(numbers, born, async () => {
      await move('big', 'old');
      const was = idOf('old');
      command.rm('old');
      make();
      numbers.set(idOf(made), was);
      await write(...change);
    });
    expect(await disk.rollback()).toEqual({ tree, errors: ['big'], conflicts: [] });
  });

  it('空目录经视图删掉，命令新建的用上了它的编号（卷上不记建立时间）：不当成它，各回各的', async () => {
    mkdirSync(disk.at('empty'));
    const numbers = new Map<string, string>();
    await renumbered(numbers, false, async () => {
      const was = idOf('empty');
      await disk.files.rmdir('empty');
      disk.put('n/y', 'y0');
      numbers.set(idOf('n'), was);
      await move('n', 'm');
    });
    expect(await disk.rollback()).toEqual({
      tree: { 'empty/': null, 'n/': null, 'n/y': 'y0' },
      errors: [],
      conflicts: [],
    });
  });
});

describe('原处先后有过不同种类的东西，这一轮之后有人改了后来那一个的权限位', () => {
  it('目录删掉、原处写成文件：目录照原来的权限位建回来，里面的写回', async () => {
    disk.put('conf/a.yaml', '原文');
    chmodSync(disk.at('conf'), 0o750);
    await disk.turn(async () => {
      await disk.files.delete('conf/a.yaml');
      await disk.files.rmdir('conf');
      await disk.files.write('conf', '合成一个文件');
    });
    chmodSync(disk.at('conf'), 0o600);
    expect(await disk.rollback()).toEqual({
      tree: { 'conf/': null, 'conf/a.yaml': '原文' },
      errors: [],
      conflicts: [],
    });
    expect(mode('conf')).toBe('750');
  });

  it('只有自己读写的文件删掉、原处建了目录：文件照原来的权限位写回', async () => {
    disk.put('conf', '原文');
    chmodSync(disk.at('conf'), 0o600);
    await disk.turn(async () => {
      await disk.files.delete('conf');
      await disk.files.mkdir('conf');
    });
    chmodSync(disk.at('conf'), 0o775);
    expect(await disk.rollback()).toEqual({ tree: { conf: '原文' }, errors: [], conflicts: [] });
    expect(mode('conf')).toBe('600');
  });
});

describe('没有备份的大文件，命令锁上它的上级目录，收尾时看不了', () => {
  const locked = async (body: () => Promise<unknown>) => {
    putAll({ big: BIG, 'p/big': BIG });
    await disk.turn(async () => {
      await body();
      chmodSync(disk.at('p'), 0);
    });
    chmodSync(disk.at('p'), 0o755);
    const { errors, conflicts } = await disk.rollback();
    return { errors, conflicts, reasons: disk.reasons() };
  };

  it('移走又移回、命令改过的：如实报', async () => {
    const body = async () => {
      await disk.files.move('p/big', 'q');
      await disk.files.move('q', 'p/big');
      command.append('p/big', '，命令加的');
    };
    const reasons = ['这一轮结束时看不了它，没有备份，不知道是不是原样'];
    expect(await locked(body)).toEqual({ errors: ['p/big'], conflicts: [], reasons });
    expect(disk.tree()['p/big']).toBe(`${BIG}，命令加的`);
    expect(disk.warnings).toEqual([
      expect.stringContaining(`记不下 ${disk.at('p/big')} 此刻的样子`),
      expect.stringMatching(/回滚或撤销没做全.*p\/big 这一轮结束时看不了它/),
    ]);
  });

  it('改过的：写明的是没有备份的原因', async () => {
    const body = () => disk.files.write('p/big', '改过');
    expect(await locked(body)).toEqual({ errors: ['p/big'], conflicts: [], reasons: ['文件过大 (1200 > 1024)'] });
  });

  it('移到那里去的：当作之后改过，不动', async () => {
    const body = () => disk.files.move('big', 'p/new');
    expect(await locked(body)).toEqual({ errors: [], conflicts: ['p/new'], reasons: [] });
  });
});

it('只改大小写的改名，收尾看到它之后、读内容之前命令删了它：写回的不再删掉', async ctx => {
  disk.put('case', '');
  if (!existsSync(disk.at('CASE'))) return ctx.skip();
  command.rm('case');
  const [home, at] = [disk.at('b'), disk.at('B')];
  const result = { restored: [], deleted: [], errors: [], conflicts: [] } as unknown as RollbackResult;
  await revert(
    { items: [{ kind: 'file', home, at, blob: 'b0', mode: 0o644 }], after: { [home]: { kind: 'absent' } } },
    disk.storage.local(disk.credential),
    { read: async () => Buffer.from('原文'), max: 1024 },
    result,
    false,
  );
  expect({ tree: disk.tree(), restored: result.restored }).toEqual({ tree: { b: '原文' }, restored: [home] });
});

describe('从某一轮回滚到会话末尾', () => {
  it('移过目录、断掉的链接，建过又改名删掉过目录的一轮：能执行，回到这一轮之前', async () => {
    disk.put('d/x', 'x0');
    symlinkSync('没有的', disk.at('link'));
    await disk.chat('t1', async () => {
      await disk.files.move('d', 'e');
      await disk.files.move('link', 'link2');
      await disk.files.write('out/a', 'a1');
      await disk.files.move('out', 'dist');
      await disk.files.delete('dist');
    });
    await disk.chat('t2', () => disk.files.write('e/x', 'x2'));
    expect(await disk.rollbackFrom('t1', 'code-and-chat')).toEqual({
      complete: true,
      tree: { 'd/': null, 'd/x': 'x0', link: '-> 没有的' },
      errors: [],
      conflicts: [],
      messages: [],
    });
  });

  it.each<[string, () => Promise<unknown>]>([
    [
      '移进新建的目录，再把那个目录删掉',
      async () => {
        await disk.files.mkdir('trash');
        await disk.files.move('d', 'trash/d');
        await disk.files.delete('trash');
      },
    ],
    ['移走之后被命令删掉', () => disk.files.move('d', 'e').then(() => command.rm('e'))],
  ])('有一轮里原有的目录没有备份、已经没了（%s）：预览就说不能执行，什么都不动', async (_name, body) => {
    disk.put('d/x', 'x0');
    disk.put('a', 'a0');
    await disk.chat('t1', body);
    await disk.chat('t2', () => disk.files.write('a', 'a2'));
    expect(await disk.rollbackFrom('t1', 'code-and-chat')).toEqual({
      complete: false,
      tree: { a: 'a2' },
      errors: [''],
      conflicts: [],
      messages: ['t1', 't2'],
    });
  });

  it('只回滚过对话的几轮文件还留着：之后从更早的一轮连文件回滚，按开始的先后从新到旧撤', async () => {
    disk.put('a', 'a0');
    // 回合的 id 是随机的，与开始的先后无关
    for (const turn of ['n', 'k', 'm']) await disk.chat(turn, () => disk.files.write('a', turn));
    expect((await disk.rollbackFrom('k', 'chat')).messages).toEqual(['n']);
    await disk.chat('j', () => disk.files.write('a', 'j'));
    expect(await disk.rollbackFrom('n', 'code-and-chat')).toEqual({
      complete: true,
      tree: { a: 'a0' },
      errors: [],
      conflicts: [],
      messages: [],
    });
  });
});

describe('这一轮之后被人改过的不动', () => {
  it.each<[string, () => Promise<unknown>, string]>([
    ['搬走的目录里，这一轮改过的一个', () => disk.files.write('e/x', 'x1'), 'e/x'],
    ['目录原处，这一轮新建的一个', () => disk.files.write('d/x', '新建的'), 'd/x'],
  ])('目录移走，之后有人改了%s：目录不移回，报出它的原处', async (_name, then, touched) => {
    putAll({ 'd/x': 'x0', 'd/y': 'y0' });
    await disk.turn(async () => {
      await disk.files.move('d', 'e');
      await then();
    });
    disk.put(touched, '主人改的');
    const { tree, ...told } = await disk.rollback();
    expect(tree).toMatchObject({ 'e/y': 'y0', [touched]: '主人改的' });
    expect(told).toEqual({ errors: ['d'], conflicts: [touched] });
  });

  it('目录移走，之后有人删了原处新建的一个文件：目录不移回，报出它的原处', async () => {
    putAll({ 'd/x': 'x0', 'd/y': 'y0' });
    await disk.turn(async () => {
      await disk.files.move('d', 'e');
      await disk.files.write('d/new', '新建的');
    });
    command.rm('d/new');
    const { tree, ...told } = await disk.rollback();
    expect(tree).toMatchObject({ 'e/x': 'x0', 'e/y': 'y0' });
    expect(told).toEqual({ errors: ['d'], conflicts: ['d/new'] });
  });

  it('目录与里面移走过的目录都移不回：各报各的', async () => {
    putAll({ 'd/in/x': BIG, 'd/y': 'y0' });
    await disk.turn(async () => {
      await disk.files.move('d', 'e');
      await disk.files.move('e/in', 'f');
      await disk.files.write('d/in/new', '新建的');
    });
    disk.put('d/in/new', '主人改的');
    const { tree, ...told } = await disk.rollback();
    expect(tree).toMatchObject({ 'e/y': 'y0', 'f/x': BIG });
    expect(told).toEqual({ errors: ['d', 'd/in'], conflicts: ['d/in/new'] });
  });

  it('目录移走之后被命令删掉，之后有人在移到的地方另放了一份：里面改过的写回，不算冲突', async () => {
    disk.put('a/x', 'x0');
    await disk.turn(async () => {
      await disk.files.write('a/x', '改过');
      await disk.files.move('a', 'e');
      command.rm('e');
    });
    disk.put('e/x', '主人写的');
    expect(await disk.rollback()).toEqual({
      tree: { 'a/': null, 'a/x': 'x0', 'e/': null, 'e/x': '主人写的' },
      errors: ['a'],
      conflicts: [],
    });
  });

  it('里层的目录移到了外层的位置，之后有人改了它里面的：它不动，挡着的如实报', async () => {
    putAll({ 'p/q/k': 'k0', 'p/q/d/z': 'z0' });
    await disk.turn(async () => {
      await disk.files.move('p/q/d', 't');
      await disk.files.move('p/q', 'u');
      await disk.files.rmdir('p');
      await disk.files.move('t', 'p');
      await disk.files.write('p/z', '改过');
    });
    disk.put('p/z', '主人写的');
    expect(await disk.rollback()).toEqual({
      tree: { 'p/': null, 'p/z': '主人写的', 'u/': null, 'u/k': 'k0' },
      errors: ['p/q', 'p/q/d/z', 'p/q/d'],
      conflicts: ['p/z'],
    });
  });

  it('几层目录分别移走，之后有人在里层目录里移走过的文件那里另放了一份：里层不带着它回去', async () => {
    putAll({ 'a/k': 'k0', 'a/b/x': 'x0' });
    await disk.turn(async () => {
      await disk.files.move('a/b/x', 'z');
      await disk.files.move('a/b', 'f');
      await disk.files.move('a', 'e');
    });
    disk.put('f/x', '主人写的');
    expect(await disk.rollback()).toEqual({
      tree: { 'a/': null, 'a/b/': null, 'a/b/x': 'x0', 'a/k': 'k0', 'f/': null, 'f/x': '主人写的' },
      errors: ['a/b'],
      conflicts: ['f/x'],
    });
  });

  it('新建文件、命令删掉、同名建目录写进去，之后有人往目录里放了文件：不删它', async () => {
    await disk.turn(async () => {
      await disk.files.write('out', '先写成文件');
      command.rm('out');
      await disk.files.write('out/a.txt', 'a');
    });
    disk.put('out/owner.txt', '主人放的');
    expect(await disk.rollback()).toEqual({
      tree: { 'out/': null, 'out/owner.txt': '主人放的' },
      errors: [],
      conflicts: [],
    });
  });

  it('大文件从移走的目录里移出，目录原处新建的同名文件之后有人删了：不往那里移', async () => {
    putAll({ 'd/x': BIG, 'd/y': 'y0' });
    await disk.turn(async () => {
      await disk.files.move('d', 'e');
      await disk.files.move('e/x', 'o');
      command.write('e/x', '命令写的');
      await disk.files.write('d/x', '新的');
    });
    rmSync(disk.at('d/x'));
    expect(await disk.rollback()).toEqual({
      tree: { 'e/': null, 'e/x': '命令写的', 'e/y': 'y0', o: BIG },
      errors: ['d'],
      conflicts: ['d/x'],
    });
  });

  it.each<[string, Record<string, string>, (files: Files) => Promise<unknown>, Tree]>([
    [
      '改过里面的文件',
      { 'd/x': 'x0' },
      async files => {
        await files.move('d', 'e');
        await files.write('e/x', 'x1');
      },
      { 'e/': null, 'e/x': 'x1' },
    ],
    [
      '里面的文件又移了出来',
      { 'd/x': 'x0', 'd/y': 'y0' },
      async files => {
        await files.move('d', 'e');
        await files.move('e/x', 'x');
      },
      { 'e/': null, 'e/y': 'y0', x: 'x0' },
    ],
    [
      '里面的文件又删掉了',
      { 'd/x': 'x0', 'd/y': 'y0' },
      async files => {
        await files.move('d', 'e');
        await files.delete('e/x');
      },
      { 'e/': null, 'e/y': 'y0' },
    ],
  ])('目录移走、%s，之后有人在目录原处建了同名的：不盖掉', async (_name, before, body, tree) => {
    putAll(before);
    await disk.turn(() => body(disk.files));
    disk.put('d/x', '主人写的');
    const { conflicts, ...result } = await disk.rollback();
    expect(result).toEqual({ tree: { 'd/': null, 'd/x': '主人写的', ...tree }, errors: [] });
    expect(conflicts.sort()).toEqual(['d', 'd/x']);
  });

  it('改过文件的目录连着移走两次，之后有人又改了那个文件：不拿备份盖掉', async () => {
    disk.put('d/x', 'x0');
    await disk.turn(async () => {
      await disk.files.write('d/x', 'x1');
      await disk.files.move('d', 'e');
      await disk.files.move('e', 'f');
    });
    disk.put('f/x', '主人写的');
    expect(await disk.rollback()).toEqual({
      tree: { 'd/': null, 'd/x': 'x0', 'f/': null, 'f/x': '主人写的' },
      errors: ['d'],
      conflicts: ['f/x'],
    });
  });

  it('大文件移走之后有人改了它，原处先后有命令写的两份，前一份经视图删掉、移走：后一份留着', async () => {
    putAll({ a: BIG, b: BIG });
    await disk.turn(async () => {
      for (const path of ['a', 'b']) {
        await disk.files.move(path, `${path}2`);
        command.write(path, '前一份');
      }
      await disk.files.delete('a');
      await disk.files.move('b', 'c');
      command.rm('c');
      for (const path of ['a', 'b']) command.write(path, '后一份');
    });
    putAll({ a2: '主人写的', b2: '主人写的' });
    const { conflicts, ...result } = await disk.rollback();
    expect(result).toEqual({ tree: { a: '后一份', a2: '主人写的', b: '后一份', b2: '主人写的' }, errors: [] });
    expect(conflicts.sort()).toEqual(['a2', 'b2']);
  });

  it('改过文件的目录移走，回滚之后有人在移到的地方建了同名的：撤销不盖掉', async () => {
    disk.put('d/x', 'x0');
    await disk.turn(async () => {
      await disk.files.write('d/x', 'x1');
      await disk.files.move('d', 'e');
    });
    await disk.rollback();
    disk.put('e/x', '主人写的');
    expect((await disk.undo()).tree).toEqual({ 'd/': null, 'd/x': 'x0', 'e/': null, 'e/x': '主人写的' });
  });

  it.each<[string, () => Promise<unknown>]>([
    [
      '命令拿来换掉新建的文件的',
      async () => {
        await disk.files.write('l', '新写的');
        command.rm('l');
        symlinkSync('v1', disk.at('l'));
      },
    ],
    [
      '移走的',
      async () => {
        symlinkSync('v1', disk.at('old'));
        await disk.files.move('old', 'l');
      },
    ],
  ])('%s链接，之后有人改了它的指向：不动', async (_name, body) => {
    putAll({ v1: '1', v2: '2' });
    await disk.turn(body);
    rmSync(disk.at('l'));
    symlinkSync('v2', disk.at('l'));
    expect(await disk.rollback()).toEqual({ tree: { l: '-> v2', v1: '1', v2: '2' }, errors: [], conflicts: ['l'] });
  });

  it.each([
    ['大文件', BIG],
    ['小文件', 'a0'],
  ])('%s移到另一个文件的原处，之后有人占了它自己的原处：留在那里，不拿那个文件的备份盖掉', async (_name, content) => {
    putAll({ a: content, b: 'b0' });
    await disk.turn(async () => {
      await disk.files.move('b', 'z');
      await disk.files.move('a', 'b');
    });
    disk.put('a', '主人写的');
    expect(await disk.rollback()).toEqual({
      tree: { a: '主人写的', b: content, z: 'b0' },
      errors: ['b'],
      conflicts: ['a'],
    });
    expect(disk.reasons()).toEqual(['原处现在是别的东西，没有盖掉它']);
  });

  it.each<[string, (files: Files) => Promise<unknown>]>([
    ['先移来、后删掉', files => files.delete('z')],
    ['一直留着', async () => {}],
  ])('文件移到另一个文件的原处，它自己的上级被命令换成了文件：留在那里，不拿那个文件（%s）的备份盖掉', async (_name, after) => {
    putAll({ 'd/x': 'x0', b: 'b0' });
    await disk.turn(async () => {
      await disk.files.move('b', 'z');
      await disk.files.move('d/x', 'b');
      command.rm('d');
      command.write('d', '命令写的');
      await after(disk.files);
    });
    const { tree, errors } = await disk.rollback();
    expect(tree).toMatchObject({ b: 'x0', d: '命令写的' });
    expect(errors.sort()).toEqual(['b', 'd/x']);
  });

  it('两个小文件互换过，半路上的位置被命令占了：都写回', async () => {
    putAll({ a: 'a0', b: 'b0' });
    await disk.turn(async () => {
      await disk.files.move('a', 'c');
      await disk.files.move('b', 'a');
      await disk.files.move('c', 'b');
      command.write('c', '命令写的');
    });
    expect(await disk.rollback()).toEqual({ tree: { a: 'a0', b: 'b0', c: '命令写的' }, errors: [], conflicts: [] });
  });

  it('移走的目录被命令移了回来，里面的文件再经视图删掉：写回', async () => {
    putAll({ 'd/x': 'x0', 'd/y': 'y0' });
    await disk.turn(async () => {
      await disk.files.move('d', 'e');
      command.move('e', 'd');
      await disk.files.delete('d/x');
    });
    expect((await disk.rollback()).tree).toEqual({ 'd/': null, 'd/x': 'x0', 'd/y': 'y0' });
  });

  it('文件删掉之后，命令在那里放的：放得下备份的换回原来的，大文件不盖掉', async () => {
    putAll({ a: 'a0', b: 'b0', big: BIG, small: 's0' });
    await disk.turn(async () => {
      await disk.files.delete('a');
      await disk.files.move('b', 'c');
      command.move('small', 'a');
      command.move('big', 'b');
    });
    expect(await disk.rollback()).toEqual({ tree: { a: 'a0', b: BIG, c: 'b0' }, errors: ['b'], conflicts: [] });
    expect(disk.reasons()).toEqual(['原处现在是别的东西，没有盖掉它']);
    expect((await disk.undo()).tree).toEqual({ a: 's0', b: BIG, c: 'b0' });
  });

  it('目录移到另一个目录的原处，命令占了它自己的原处：里面的文件不拿那个目录里删掉的盖掉', async () => {
    putAll({ 'a/x': 'a 的', 'b/x': 'b 的' });
    await disk.turn(async () => {
      await disk.files.delete('a/x');
      await disk.files.move('a', 'c');
      await disk.files.move('b', 'a');
      command.write('b/built', '命令写的');
    });
    const done = disk.tree();
    const { tree, errors } = await disk.rollback();
    expect(tree).toEqual(done);
    expect(new Set(errors)).toEqual(new Set(['a', 'a/x', 'b']));
  });

  it('删掉的文件原处由命令放了大文件，目录移走、原处又新建了一个：大文件随目录回去，不被盖掉', async () => {
    putAll({ 'd/x': 'x0', big: BIG });
    await disk.turn(async () => {
      await disk.files.delete('d/x');
      command.move('big', 'd/x');
      await disk.files.move('d', 'e');
      await disk.files.write('d/x', '新的');
    });
    expect(await disk.rollback()).toEqual({
      tree: { 'd/': null, 'd/x': BIG },
      errors: ['d/x'],
      conflicts: [],
    });
  });

  it('她自己写成大文件的照样换回', async () => {
    disk.put('a', 'a0');
    await disk.turn(() => disk.files.write('a', BIG));
    expect(await disk.rollback()).toEqual({ tree: { a: 'a0' }, errors: [], conflicts: [] });
  });

  it('目录移到另一个目录的原处，之后有人占了它自己的原处：里面的文件不拿那个目录的备份盖掉', async () => {
    putAll({ 'd/x': BIG, 'e/x': 'x0' });
    await disk.turn(async () => {
      await disk.files.move('e/x', 'z');
      await disk.files.rmdir('e');
      await disk.files.move('d', 'e');
    });
    disk.put('d', '主人写的');
    expect(await disk.rollback()).toEqual({
      tree: { d: '主人写的', 'e/': null, 'e/x': BIG, z: 'x0' },
      errors: ['e', 'e/x'],
      conflicts: ['d'],
    });
  });

  it('新建的文件被命令删掉，之后有人在那里放了指向的还不在的链接：不删它', async () => {
    disk.put('a', 'a0');
    await disk.turn(async () => {
      await disk.files.write('a', 'a1');
      await disk.files.write('current', '新的');
      command.rm('current');
    });
    symlinkSync('还没建出来', disk.at('current'));
    expect(await disk.rollback()).toEqual({
      tree: { a: 'a0', current: '-> 还没建出来' },
      errors: [],
      conflicts: [],
    });
    expect(await disk.undo()).toEqual({ tree: { a: 'a1', current: '-> 还没建出来' }, errors: [], conflicts: [] });
  });

  it('移走的链接被命令删掉、新建的空目录之后有人删了：没有要动的，那里之后变了不算冲突', async () => {
    symlinkSync('目标', disk.at('l'));
    await disk.turn(async () => {
      await disk.files.move('l', 'k');
      command.rm('k');
      await disk.files.mkdir('n');
    });
    command.rm('n');
    disk.put('l', '主人写的');
    expect(await disk.rollback()).toEqual({ tree: { l: '主人写的' }, errors: ['l'], conflicts: [] });
  });

  it.each<[string, (files: Files) => Promise<unknown>, string[]]>([
    ['没有备份的覆写', files => files.write('big', '她写的'), ['big']],
    ['移走又移了回来', files => files.move('d', 'e').then(() => files.move('e', 'd')), []],
    ['改过又改了回来', files => files.write('d/x', 'x1').then(() => files.write('d/x', 'x0')), []],
  ])('%s：回滚什么都没动，不报成恢复了', async (_name, body, errors) => {
    putAll({ 'd/x': 'x0', big: BIG });
    await disk.turn(() => body(disk.files));
    const before = disk.tree();
    expect(await disk.rollback()).toEqual({ tree: before, errors, conflicts: [] });
    expect(disk.restored()).toEqual([]);
  });

  it('没有备份的覆写，之后又被人改了：只报没有备份，不算冲突', async () => {
    disk.put('big', BIG);
    await disk.turn(() => disk.files.write('big', '覆写的'));
    disk.put('big', '主人改的');
    expect(await disk.rollback()).toEqual({ tree: { big: '主人改的' }, errors: ['big'], conflicts: [] });
  });

  it('文件移走、命令把移到的那份换成了空目录，之后有人在那里放了文件：原处写回备份，放的不动', async () => {
    disk.put('a', 'a0');
    await disk.turn(async () => {
      await disk.files.move('a', 'b');
      command.rm('b');
      mkdirSync(disk.at('b'));
    });
    command.rm('b');
    disk.put('b', '主人放的');
    expect(await disk.rollback()).toEqual({ tree: { a: 'a0', b: '主人放的' }, errors: [], conflicts: ['b'] });
  });

  it.each<[string, (files: Files) => Promise<unknown>]>([
    ['移走', files => files.move('b', 'z')],
    ['删掉', files => files.delete('b')],
    ['移走再删掉', files => files.move('b', 'z').then(() => files.delete('z'))],
  ])('一个%s，另一个移到它的原处，之后有人改了移来的权限位：跟着移来的回去，不算到那一个上', async (_name, away) => {
    putAll({ a: 'a0', b: 'b0' });
    const was = mode('b');
    await disk.turn(async () => {
      await away(disk.files);
      await disk.files.move('a', 'b');
    });
    chmodSync(disk.at('b'), 0o600);
    await disk.rollback();
    expect(seen()).toEqual({ tree: { a: 'a0', b: 'b0' }, modes: { a: '600', b: was } });
  });

  it('移到一个的原处的又删掉，那里写了新的，之后有人改了新的那份的权限位：回到原处的照后来的，删掉的照原来的', async () => {
    putAll({ a: 'a0', b: 'b0' });
    const was = mode('b');
    await disk.turn(async () => {
      await disk.files.write('a', '改过');
      await disk.files.move('a', 'c');
      await disk.files.move('b', 'a');
      await disk.files.delete('a');
      await disk.files.write('a', '新写的');
    });
    chmodSync(disk.at('a'), 0o600);
    await disk.rollback();
    expect(seen()).toEqual({ tree: { a: 'a0', b: 'b0' }, modes: { a: '600', b: was } });
  });

  it('移走的目录里面之后有人改过，它原来的上级那里有人放了文件：两处算冲突，它没回去也报', async () => {
    putAll({ 'd/s/f': 'f0', 'd/k': 'k0' });
    await disk.turn(async () => {
      await disk.files.move('d/s', 'x');
      await disk.files.write('x/f', '改过');
      await disk.files.move('d', 'e');
    });
    disk.put('x/f', '主人改的');
    disk.put('d', '主人放的');
    const { errors, conflicts } = await disk.rollback();
    expect({ errors, conflicts: conflicts.sort() }).toEqual({
      errors: ['d/s/f', 'd/s'],
      conflicts: ['d', 'x/f'],
    });
    expect(disk.reasons()[1]).toBe(stillAt('x'));
  });

  it('文件删掉再写同名的，之后有人改了它的权限位：写回时照后来的', async () => {
    disk.put('.env', 'KEY=0');
    await disk.turn(async () => {
      await disk.files.delete('.env');
      await disk.files.write('.env', 'KEY=1');
    });
    chmodSync(disk.at('.env'), 0o600);
    await disk.rollback();
    expect(seen()).toEqual({ tree: { '.env': 'KEY=0' }, modes: { '.env': '600' } });
  });

  it('文件移开再在原处写新的，之后有人改了新的那份的权限位：回到原处的照后来的', async () => {
    disk.put('.env', 'KEY=0');
    await disk.turn(async () => {
      await disk.files.move('.env', '.env.bak');
      await disk.files.write('.env', 'KEY=1');
    });
    chmodSync(disk.at('.env'), 0o600);
    await disk.rollback();
    expect(seen()).toEqual({ tree: { '.env': 'KEY=0' }, modes: { '.env': '600' } });
  });

  it('搬空删掉又重建的目录，之后有人改了它的权限位：回滚、撤销建回来时照后来的', async () => {
    disk.put('keys/id', 'k0');
    await disk.turn(async () => {
      await disk.files.move('keys/id', 'id');
      await disk.files.rmdir('keys');
      await disk.files.mkdir('keys');
    });
    chmodSync(disk.at('keys'), 0o700);
    expect(await disk.rollback()).toEqual({ tree: { 'keys/': null, 'keys/id': 'k0' }, errors: [], conflicts: [] });
    expect(mode('keys')).toBe('700');
    chmodSync(disk.at('keys'), 0o711);
    expect(await disk.undo()).toEqual({ tree: { id: 'k0', 'keys/': null }, errors: [], conflicts: [] });
    expect(mode('keys')).toBe('711');
  });

  it('搬空删掉的目录，之后有人在原处建了空目录：就用它，里面的照样写回；撤销时建回新建的目录也是', async () => {
    disk.put('keys/id', 'k0');
    await disk.turn(async () => {
      await disk.files.delete('keys/id');
      await disk.files.rmdir('keys');
      await disk.files.mkdir('box');
    });
    mkdirSync(disk.at('keys'), { mode: 0o700 });
    expect(await disk.rollback()).toEqual({ tree: { 'keys/': null, 'keys/id': 'k0' }, errors: [], conflicts: [] });
    mkdirSync(disk.at('box'), { mode: 0o700 });
    await disk.undo();
    expect([mode('keys'), mode('box')]).toEqual(['700', '700']);
  });

  it.each<[string, () => void, Tree]>([
    ['写了文件', () => disk.put('out', '主人写的'), { out: '主人写的' }],
    ['放了链接', () => symlinkSync('别处', disk.at('out')), { out: '-> 别处' }],
  ])('回滚清掉的新建的目录，之后有人在原处%s：撤销不动它', async (_name, later, tree) => {
    await disk.turn(() => disk.files.mkdir('out'));
    await disk.rollback();
    later();
    expect(await disk.undo()).toEqual({ tree, errors: [], conflicts: ['out'] });
  });

  it.each<[string, Record<string, string>, (files: Files) => Promise<unknown>, string, Record<string, string>]>([
    [
      '目录移进另一个目录，那个目录改了名：写明的是都撤完之后在哪',
      { 'd/x': 'x0', 'e/k': 'k0' },
      async files => {
        await files.move('d', 'e/s');
        await files.move('e', 'f');
        await files.write('d/new', '新写的');
      },
      'd/new',
      { d: 'e/s' },
    ],
    [
      '大文件移进一个目录，那个目录改了名：写明的是都撤完之后在哪',
      { d: BIG, 'e/k': 'k0' },
      async files => {
        await files.move('d', 'e/d');
        await files.move('e', 'f');
        await files.write('d/new', '新写的');
      },
      'd/new',
      { d: 'e/d' },
    ],
    [
      '文件改了名',
      { f: 'f0' },
      async files => {
        await files.move('f', 'g');
        await files.write('f/new', '新写的');
      },
      'f/new',
      { f: 'g' },
    ],
    [
      '目录搬空删掉，原处又有了目录：就在原处，不报',
      { 'd/x': 'x0' },
      async files => {
        await files.move('d', 'e');
        await files.move('e/x', 'x');
        await files.rmdir('e');
        await files.write('d/new', '新写的');
      },
      'd/new',
      {},
    ],
    [
      '文件改名再删掉：没有写回',
      { f: 'f0' },
      async files => {
        await files.move('f', 'g');
        await files.delete('g');
        await files.write('f/new', '新写的');
      },
      'f/new',
      { f: '' },
    ],
    [
      '文件删掉：没有写回',
      { f: 'f0' },
      async files => {
        await files.delete('f');
        await files.write('f/new', '新写的');
      },
      'f/new',
      { f: '' },
    ],
    [
      '改过的文件被命令删掉：没有写回',
      { f: 'f0' },
      async files => {
        await files.write('f', '改过');
        command.rm('f');
        await files.write('f/new', '新写的');
      },
      'f/new',
      { f: '' },
    ],
  ])('原处新建了目录、之后有人改了里面的，%s', async (_name, start, body, touched, left) => {
    putAll(start);
    await disk.turn(() => body(disk.files));
    disk.put(touched, '主人改的');
    const { tree, ...told } = await disk.rollback();
    expect(tree[touched]).toBe('主人改的');
    expect(told).toEqual({ errors: Object.keys(left), conflicts: [touched] });
    expect(disk.reasons()).toEqual(Object.values(left).map(at => (at ? stillAt(at) : NOT_WRITTEN)));
    for (const at of Object.values(left)) if (at) expect(existsSync(disk.at(at))).toBe(true);
  });

  it.each<[string, () => void, (files: Files) => Promise<unknown>]>([
    ['文件删掉', () => disk.put('d', 'd0'), files => files.delete('d')],
    ['空目录删掉', () => mkdirSync(disk.at('d')), files => files.rmdir('d')],
  ])('%s，原处新建了目录，之后有人删了里面的：没有写回，如实报', async (_name, start, body) => {
    start();
    await disk.turn(async () => {
      await body(disk.files);
      await disk.files.write('d/new', '新写的');
    });
    command.rm('d/new');
    expect(await disk.rollback()).toEqual({ tree: {}, errors: ['d'], conflicts: ['d/new'] });
    expect(disk.reasons()).toEqual([NOT_WRITTEN]);
  });

  it.each<[string, () => void, Tree]>([
    ['删掉了', () => command.rm('d'), {}],
    ['改了名', () => command.move('d', 'mine'), { 'mine/': null, 'mine/x': '改过' }],
    [
      '换成了文件',
      () => {
        command.rm('d');
        disk.put('d', '主人写的');
      },
      { d: '主人写的' },
    ],
  ])('目录移走又移了回来、里面写过，之后有人把它%s：没有要移回的，不报', async (_name, later, tree) => {
    disk.put('d/x', 'x0');
    await disk.turn(async () => {
      await disk.files.move('d', 'e');
      await disk.files.move('e', 'd');
      await disk.files.write('d/x', '改过');
    });
    later();
    expect(await disk.rollback()).toEqual({ tree, errors: [], conflicts: ['d/x'] });
  });

  it.each<[string, () => void, Tree]>([
    ['删掉了', () => command.rm('d'), {}],
    ['改了名', () => command.move('d', 'mine'), { 'mine/': null, 'mine/k': 'k0' }],
  ])('目录移走又移了回来、其间删掉过里面的文件，之后有人把目录%s：文件在原处写回', async (_name, later, left) => {
    putAll({ 'd/x': 'x0', 'd/k': 'k0' });
    await disk.turn(async () => {
      await disk.files.move('d', 'e');
      await disk.files.delete('e/x');
      await disk.files.move('e', 'd');
    });
    later();
    expect(await disk.rollback()).toEqual({ tree: { 'd/': null, 'd/x': 'x0', ...left }, errors: [], conflicts: [] });
  });

  it.each<[string, string, () => Promise<unknown>, string[]]>([
    ['移走又移了回来', 'd', () => disk.files.move('d', 'e').then(() => disk.files.move('e', 'd')), []],
    ['只改了大小写', 'D', () => disk.files.move('d', 'D'), ['d']],
  ])('目录%s、里面删掉一个又改了一个，之后有人改了改过的那个：删掉的照样写回', async (_name, now, moved, errors) => {
    putAll({ 'd/x': 'x0', 'd/y': 'y0' });
    if (now === 'D' && !existsSync(disk.at('D'))) return; // 分大小写的卷上是两个目录
    await disk.turn(async () => {
      await moved();
      await disk.files.delete(`${now}/x`);
      await disk.files.write(`${now}/y`, 'y1');
    });
    disk.put(`${now}/y`, '主人改的');
    expect(await disk.rollback()).toEqual({
      tree: { [`${now}/`]: null, [`${now}/x`]: 'x0', [`${now}/y`]: '主人改的' },
      errors,
      conflicts: [`${now}/y`],
    });
  });

  it('目录移走、原处新建了一个，之后有人改了新建的里面的、又删了移走的：经过那里的文件照样写回，不说成占着', async () => {
    putAll({ 'd/x': 'x0', 'e/y': 'y0' });
    await disk.turn(async () => {
      await disk.files.delete('e/y');
      await disk.files.rmdir('e');
      await disk.files.move('d', 'e');
      await disk.files.write('d/new', '新写的');
    });
    disk.put('d/new', '主人改的');
    command.rm('e');
    expect(await disk.rollback()).toEqual({
      tree: { 'd/': null, 'd/new': '主人改的', 'e/': null, 'e/y': 'y0' },
      errors: [],
      conflicts: ['e', 'd/new'],
    });
  });

  it('文件改过、移走，原处新建了目录，之后有人改了目录里面的、又删了移走的那份：写明没有写回', async () => {
    disk.put('f', 'f0');
    await disk.turn(async () => {
      await disk.files.write('f', '改过');
      await disk.files.move('f', 'g');
      await disk.files.write('f/new', '新写的');
    });
    disk.put('f/new', '主人改的');
    command.rm('g');
    const { errors, conflicts } = await disk.rollback();
    expect({ errors, conflicts }).toEqual({ errors: ['f'], conflicts: ['g', 'f/new'] });
    expect(disk.reasons()).toEqual([NOT_WRITTEN]);
  });

  it('目录移走，命令在原处放的大文件经视图删掉、那里又新建了目录，之后有人改了里面的：两样各报各的', async () => {
    disk.put('d/x', 'x0');
    await disk.turn(async () => {
      await disk.files.move('d', 'e');
      disk.put('d', BIG);
      await disk.files.delete('d');
      await disk.files.write('d/new', '新写的');
    });
    disk.put('d/new', '主人改的');
    const { errors, conflicts } = await disk.rollback();
    expect({ errors, conflicts }).toEqual({ errors: ['d', 'd'], conflicts: ['d/new'] });
    expect(disk.reasons()).toEqual([expect.stringContaining('文件过大'), stillAt('e')]);
  });

  it('移到另一个目录名下的目录，之后有人换了大小写、又在里面放了与挪走的同名的：不带走他放的', async ctx => {
    putAll({ 'o/k': 'k0', 'd/f': 'f0' });
    if (!existsSync(disk.at('D'))) return ctx.skip(); // 分大小写的卷上是两个目录
    await disk.turn(async () => {
      await disk.files.move('d', 'old');
      await disk.files.move('old/f', 'e');
      await disk.files.move('o', 'd');
    });
    command.move('d', 'D');
    disk.put('D/f', '主人放的');
    const { tree, errors, conflicts } = await disk.rollback();
    expect({ tree, conflicts }).toEqual({
      tree: { 'D/': null, 'D/f': '主人放的', 'D/k': 'k0', 'old/': null, e: 'f0' },
      conflicts: ['d/f'],
    });
    expect(errors).toEqual(['d', 'o']);
  });

  it('这一轮新建的空目录之后有人删掉，原有的空目录回去时经过那里：不当成新建的删掉', async () => {
    disk.put('src/f', 'f0');
    mkdirSync(disk.at('logs'));
    const start = disk.tree();
    await disk.turn(async () => {
      await disk.files.move('src', 'old');
      await disk.files.move('logs', 'old/logs');
      await disk.files.mkdir('src');
      await disk.files.mkdir('src/logs');
    });
    command.rm('src/logs');
    expect(await disk.rollback()).toEqual({ tree: start, errors: [], conflicts: [] });
  });

  describe('删掉的空目录，原处所在的目录是移来的，之后有人在里面建了一个同名的：它随移来的目录走，原处另建', () => {
    it('回滚', async () => {
      mkdirSync(disk.at('app/logs'), { recursive: true });
      disk.put('build/f', 'f0');
      await disk.turn(async () => {
        await disk.files.rmdir('app/logs');
        await disk.files.rmdir('app');
        await disk.files.move('build', 'app');
      });
      mkdirSync(disk.at('app/logs'));
      expect(await disk.rollback()).toEqual({
        tree: { 'app/': null, 'app/logs/': null, 'build/': null, 'build/f': 'f0', 'build/logs/': null },
        errors: [],
        conflicts: [],
      });
    });

    it('撤销', async () => {
      disk.put('src/f', 'f0');
      await disk.turn(async () => {
        await disk.files.move('src', 'old');
        await disk.files.mkdir('src');
        await disk.files.mkdir('src/lib');
      });
      expect(await disk.rollback()).toEqual({ tree: { 'src/': null, 'src/f': 'f0' }, errors: [], conflicts: [] });
      mkdirSync(disk.at('src/lib'));
      expect(await disk.undo()).toEqual({
        tree: { 'old/': null, 'old/f': 'f0', 'old/lib/': null, 'src/': null, 'src/lib/': null },
        errors: [],
        conflicts: [],
      });
    });
  });

  describe.skipIf(process.getuid?.() === 0)('放着它的目录之后进不去了：只报一条，不动它', () => {
    it.each<[string, () => Promise<unknown>, Tree]>([
      ['改过的文件', () => disk.files.write('d/f', '改过'), { 'd/': null, 'd/f': '改过', g: 'g0' }],
      [
        '移进去的文件：原处照样写回',
        () => disk.files.move('g', 'd/g'),
        { 'd/': null, 'd/f': 'f0', 'd/g': 'g0', g: 'g0' },
      ],
      ['新建的目录', () => disk.files.mkdir('d/new'), { 'd/': null, 'd/f': 'f0', 'd/new/': null, g: 'g0' }],
      [
        '移进去又删掉的文件，那里又新写了一个：删掉的照样写回',
        async () => {
          await disk.files.move('g', 'd/g');
          await disk.files.delete('d/g');
          await disk.files.write('d/g', '新写的');
        },
        { 'd/': null, 'd/f': 'f0', 'd/g': '新写的', g: 'g0' },
      ],
    ])('%s', async (_name, body, left) => {
      putAll({ 'd/f': 'f0', g: 'g0' });
      await disk.turn(body);
      chmodSync(disk.at('d'), 0);
      // 样子也看不了：只看报出来的
      await expect(disk.rollback()).rejects.toThrow('EACCES');
      chmodSync(disk.at('d'), 0o755);
      expect(disk.reasons()).toHaveLength(1);
      expect(disk.tree()).toEqual(left);
    });
  });

  describe.skipIf(process.getuid?.() === 0)('移到的那份之后读不出内容：只报它，原处照样写回', () => {
    it.each<[string, () => Promise<unknown>, string, Tree]>([
      [
        '改过再移走的文件',
        async () => {
          await disk.files.write('b', '改过');
          await disk.files.move('b', 'c');
        },
        'c',
        { b: 'b0', c: '改过', 'src/': null, 'src/f': 'f0', 'src/k': 'k0' },
      ],
      [
        '移走的目录里改过的',
        async () => {
          await disk.files.move('src', 'lib');
          await disk.files.write('lib/f', '改过');
        },
        'lib/f',
        { b: 'b0', 'lib/': null, 'lib/f': '改过', 'lib/k': 'k0', 'src/': null, 'src/f': 'f0' },
      ],
    ])('%s', async (_name, body, locked, left) => {
      putAll({ b: 'b0', 'src/f': 'f0', 'src/k': 'k0' });
      await disk.turn(body);
      chmodSync(disk.at(locked), 0);
      await expect(disk.rollback()).rejects.toThrow('EACCES');
      chmodSync(disk.at(locked), 0o644);
      expect(disk.tree()).toEqual(left);
      expect(disk.reasons()[0]).toContain('EACCES');
      expect(disk.reasons().slice(1)).toEqual(locked === 'c' ? [] : [stillAt('lib')]);
    });
  });

  it.skipIf(process.getuid?.() === 0)('原处换成了新建的目录，之后进不去了：每一处只报一次', async () => {
    disk.put('c', 'c0');
    await disk.turn(async () => {
      await disk.files.delete('c');
      await disk.files.mkdir('c/sub');
    });
    chmodSync(disk.at('c'), 0);
    await expect(disk.rollback()).rejects.toThrow('EACCES');
    chmodSync(disk.at('c'), 0o755);
    expect(disk.reasons().sort()).toEqual([
      expect.stringMatching(/EACCES.*\/work\/c\/sub'$/),
      expect.stringMatching(/EACCES.*\/work\/c'$/),
    ]);
  });

  it.skipIf(process.getuid?.() === 0)('原处写了新的，之后放着它的目录变成只读：同一处同一个原因只报一次', async () => {
    disk.put('d/app.conf', 'v0');
    await disk.turn(async () => {
      await disk.files.move('d/app.conf', 'd/app.conf.bak');
      await disk.files.write('d/app.conf', 'v1');
    });
    chmodSync(disk.at('d'), 0o555);
    const { errors } = await disk.rollback();
    chmodSync(disk.at('d'), 0o755);
    expect(errors).toEqual(['d/app.conf']);
  });

  it.skipIf(process.getuid?.() === 0)(
    '大文件删掉、原处写了新的，之后放着它的目录变成只读：没有备份与新写的没删掉各报各的',
    async () => {
      disk.put('d/log', BIG);
      await disk.turn(async () => {
        await disk.files.delete('d/log');
        await disk.files.write('d/log', '新写的');
      });
      chmodSync(disk.at('d'), 0o555);
      const { errors, tree } = await disk.rollback();
      chmodSync(disk.at('d'), 0o755);
      expect(tree).toEqual({ 'd/': null, 'd/log': '新写的' });
      expect(errors).toEqual(['d/log', 'd/log']);
      expect(disk.reasons()).toEqual([expect.stringContaining('文件过大'), expect.stringContaining('EACCES')]);
    },
  );

  it('改过的文件被命令换成了目录，里面写过的之后又被人改了：文件没有写回，如实报', async () => {
    disk.put('f', 'f0');
    await disk.turn(async () => {
      await disk.files.write('f', '改过');
      command.rm('f');
      mkdirSync(disk.at('f'));
      await disk.files.write('f/x', '新写的');
    });
    disk.put('f/x', '主人改的');
    expect(await disk.rollback()).toEqual({
      tree: { 'f/': null, 'f/x': '主人改的' },
      errors: ['f'],
      conflicts: ['f/x'],
    });
    expect(disk.reasons()).toEqual([NOT_WRITTEN]);
  });

  it('改过又移走的文件命令改过权限位，原处新建了目录、里面的之后有人改了：写明它还在哪', async () => {
    disk.put('f', 'f0');
    await disk.turn(async () => {
      await disk.files.write('f', '改过');
      await disk.files.move('f', 'g');
      chmodSync(disk.at('g'), 0o600);
      await disk.files.write('f/new', '新写的');
    });
    disk.put('f/new', '主人改的');
    const { errors, conflicts } = await disk.rollback();
    expect({ errors, conflicts }).toEqual({ errors: ['f'], conflicts: ['f/new'] });
    expect(disk.reasons()).toEqual([stillAt('g')]);
  });

  it.each<[string, () => void, string[]]>([
    ['改了里面的：权限位没回去，如实报', () => {}, ['d']],
    ['改了里面的，又改了它的权限位：照后来的，不报', () => chmodSync(disk.at('d'), 0o750), []],
  ])('只有自己进得去的空目录删掉，原处新建了目录，之后有人%s', async (_name, later, errors) => {
    mkdirSync(disk.at('d'), { mode: 0o700 });
    await disk.turn(async () => {
      await disk.files.rmdir('d');
      await disk.files.write('d/new', '新写的');
    });
    disk.put('d/new', '主人改的');
    later();
    const now = mode('d');
    const { tree: _tree, ...told } = await disk.rollback();
    expect({ ...told, mode: mode('d') }).toEqual({ errors, conflicts: ['d/new'], mode: now });
    expect(disk.reasons()).toEqual(errors.map(() => NOT_WRITTEN));
  });

  it.skipIf(process.getuid?.() === 0)('新建的目录之后有人让它进不去：删不掉的报错，别的照样回去', async () => {
    disk.put('a', 'a0');
    await disk.turn(async () => {
      await disk.files.write('a', 'a1');
      // 放在工作目录外面：看工作目录的样子时不经过它
      await disk.files.mkdir('../n');
      await disk.files.mkdir('../n/m');
    });
    chmodSync(disk.at('../n'), 0);
    const { tree, errors, conflicts } = await disk.rollback().finally(() => chmodSync(disk.at('../n'), 0o755));
    expect(tree).toEqual({ a: 'a0' });
    expect([errors.length > 0, conflicts]).toEqual([true, []]);
  });

  it('大文件移走又覆写，命令把它换成了目录，之后没有人动过：只报没有备份的那一条', async () => {
    disk.put('a', BIG);
    await disk.turn(async () => {
      await disk.files.move('a', 'e');
      await disk.files.write('e', '覆写的');
      command.rm('e');
      disk.put('e/k', '命令写的');
    });
    expect(await disk.rollback()).toEqual({ tree: { 'e/': null, 'e/k': '命令写的' }, errors: ['a'], conflicts: [] });
    expect(disk.reasons()).toEqual([expect.stringContaining('文件过大')]);
  });

  it('大文件移走又覆写，原处新建了目录、之后有人改了里面的：只报没有备份的那一条', async () => {
    disk.put('a', BIG);
    await disk.turn(async () => {
      await disk.files.move('a', 'e');
      await disk.files.write('e', '覆写的');
      await disk.files.write('a/new', '新写的');
    });
    disk.put('a/new', '主人改的');
    const { errors, conflicts } = await disk.rollback();
    expect({ errors, conflicts }).toEqual({ errors: ['a'], conflicts: ['a/new'] });
    expect(disk.reasons()).toEqual([expect.stringContaining('文件过大')]);
  });

  it.each<[string, (files: Files) => Promise<unknown>, string, string[]]>([
    ['链接移走', files => files.move('l', 'k'), 'k', ['k']],
    ['目录移走', files => files.move('d', 'e'), 'e', ['e']],
    ['目录移走又移了回来', files => files.move('d', 'e').then(() => files.move('e', 'd')), 'd', []],
  ])('%s，之后有人把它删了：原处不建东西', async (_name, body, at, conflicts) => {
    disk.put('d/x', 'x0');
    symlinkSync('none', disk.at('l'));
    await disk.turn(() => body(disk.files));
    command.rm(at);
    const before = seen();
    expect({ ...(await disk.rollback()), ...seen() }).toEqual({ ...before, errors: [], conflicts });
  });

  it.each<[string, (files: Files) => Promise<unknown>, string, () => void, string[]]>([
    [
      '目录移走又移了回来，之后有人换成了文件',
      files => files.move('d', 'e').then(() => files.move('e', 'd')),
      'd',
      () => disk.put('d', '主人写的'),
      [],
    ],
    [
      '链接移走又移了回来，之后有人换成了文件',
      files => files.move('l', 'e').then(() => files.move('e', 'l')),
      'l',
      () => disk.put('l', '主人写的'),
      [],
    ],
    [
      '大文件移走又移了回来，之后有人换成了空目录',
      files => files.move('big', 'e').then(() => files.move('e', 'big')),
      'big',
      () => mkdirSync(disk.at('big')),
      [],
    ],
    [
      '大文件覆写过，之后有人换成了空目录',
      files => files.write('big', '她写的'),
      'big',
      () => mkdirSync(disk.at('big')),
      ['big'],
    ],
  ])('%s：不动，也不报成恢复了', async (_name, body, at, put, errors) => {
    putAll({ 'd/x': 'x0', big: BIG });
    symlinkSync('none', disk.at('l'));
    await disk.turn(() => body(disk.files));
    command.rm(at);
    put();
    const before = seen();
    expect({ ...(await disk.rollback()), ...seen() }).toEqual({ ...before, errors, conflicts: [] });
    expect(disk.restored()).toEqual([]);
  });

  it.each<[string, (files: Files) => Promise<unknown>]>([
    ['新建了一个文件', files => files.write('d', '新的')],
    ['移来了一个大文件', files => files.move('a', 'd')],
  ])('空目录删掉、原处%s，之后有人把它换成了空目录：不动', async (_name, body) => {
    disk.put('a', BIG);
    mkdirSync(disk.at('d'));
    await disk.turn(async () => {
      await disk.files.rmdir('d');
      await body(disk.files);
    });
    command.rm('d');
    mkdirSync(disk.at('d'), { mode: 0o700 });
    const before = seen();
    expect({ ...(await disk.rollback()), ...seen() }).toEqual({ ...before, errors: [], conflicts: ['d'] });
  });

  it('文件移走、原处新建了一个，之后有人把新建的删了：原处不动，移走的也不移回', async () => {
    disk.put('a', 'a0');
    await disk.turn(async () => {
      await disk.files.move('a', 'b');
      await disk.files.write('a', '新的');
    });
    rmSync(disk.at('a'));
    expect(await disk.rollback()).toEqual({ tree: { b: 'a0' }, errors: [], conflicts: ['a'] });
  });

  it.each<[string, Record<string, string>, string, Tree, (files: Files) => Promise<unknown>]>([
    [
      '文件移走，改移到的那一份：原处写回备份',
      { a: 'a0' },
      'b',
      { a: 'a0', b: '主人改的' },
      files => files.move('a', 'b'),
    ],
    ['文件移走，原处又建了一个', { a: 'a0' }, 'a', { a: '主人改的', b: 'a0' }, files => files.move('a', 'b')],
    [
      '目录移走、改里面的文件：原处写回备份',
      { 'd/x': 'x0' },
      'e/x',
      { 'd/': null, 'd/x': 'x0', 'e/': null, 'e/x': '主人改的' },
      async files => {
        await files.move('d', 'e');
        await files.write('e/x', 'x1');
      },
    ],
    [
      '改目录里的文件、目录移走：原处写回这一轮之前的',
      { 'd/x': 'x0', 'd/y': 'y0' },
      'e/x',
      { 'd/': null, 'd/x': 'x0', 'e/': null, 'e/x': '主人改的', 'e/y': 'y0' },
      async files => {
        await files.write('d/x', 'x1');
        await files.move('d', 'e');
      },
    ],
    [
      '目录移了两次，中间改过里面的文件：写回这一轮之前的路径，不写在半路上',
      { 'd/x': 'x0' },
      'f/x',
      { 'd/': null, 'd/x': 'x0', 'f/': null, 'f/x': '主人改的' },
      async files => {
        await files.move('d', 'e');
        await files.write('e/x', 'x1');
        await files.move('e', 'f');
      },
    ],
    [
      '文件从目录里移出来、目录再移走，之后有人在新目录里又建了同名的',
      { 'd/x': 'x0', 'd/y': 'y0' },
      'e/x',
      { 'd/': null, 'd/x': 'x0', 'e/': null, 'e/x': '主人改的', 'e/y': 'y0' },
      async files => {
        await files.move('d/x', 'x');
        await files.move('d', 'e');
      },
    ],
  ])('%s', async (_name, before, edited, after, body) => {
    putAll(before);
    await disk.turn(() => body(disk.files));
    disk.put(edited, '主人改的');
    // 搬走的目录里有人改过，不移回，如实报
    const errors = 'd/x' in before ? ['d'] : [];
    expect(await disk.rollback()).toEqual({ tree: after, errors, conflicts: [edited] });
  });
});

describe('经隔离档的凭据：命令把路径换成指到读不得处的链接，结果与全机档一样', () => {
  const outside = '../outside';
  it.each<[string, () => void, () => Promise<unknown>, (() => void)?]>([
    [
      '上级目录换成指到那边的，那边有同名的',
      () => putAll({ 'd/x': 'x0', [`${outside}/x`]: '外面的' }),
      async () => {
        await disk.files.write('d/x', 'x1');
        command.rm('d');
        symlinkSync(disk.at(outside), disk.at('d'));
      },
    ],
    [
      '大文件移到的目录换成指到那边的，那边有同名的',
      () => putAll({ big: BIG, [`${outside}/big`]: '外面的' }),
      async () => {
        await disk.files.move('big', 'd/big');
        command.rm('d');
        symlinkSync(disk.at(outside), disk.at('d'));
      },
    ],
    [
      '改过的文件换成指到那边的',
      () => putAll({ a: 'a0', [`${outside}/x`]: '外面的' }),
      async () => {
        await disk.files.write('a', 'a1');
        command.rm('a');
        symlinkSync(disk.at(`${outside}/x`), disk.at('a'));
      },
    ],
    [
      '指到那边的链接移走，原处建成目录写了同名的',
      () => {
        putAll({ [`${outside}/x`]: '外面的' });
        symlinkSync(disk.at(outside), disk.at('cur'));
      },
      async () => {
        await disk.files.move('cur', 'old');
        await disk.files.write('cur/x', '她写的');
      },
    ],
    [
      '改过的文件，之后有人把上级换成指到那边的',
      () => putAll({ 'd/x': 'x0', [`${outside}/x`]: '外面的' }),
      () => disk.files.write('d/x', 'x1'),
      () => {
        command.rm('d');
        symlinkSync(disk.at(outside), disk.at('d'));
      },
    ],
  ])('%s', async (_name, prepare, body, later) => {
    const results: unknown[] = [];
    for (const tier of ['full', 'isolated'] as const) {
      await disk.close();
      disk = await realDiskCheckpoint(tier);
      prepare();
      const linked = (tree: Tree) => JSON.stringify(tree).replaceAll(disk.at(outside), '外面');
      await disk.turn(body);
      later?.();
      for (const step of [disk.rollback, disk.undo]) {
        const { tree, ...reported } = await step();
        results.push([linked(tree), reported, linked(disk.tree(outside))]);
      }
    }
    expect(results.slice(2)).toEqual(results.slice(0, 2));
  });
});

describe('交给检查点的只读者', () => {
  type Mutate = CheckpointServiceImpl['beforeMutate'];
  /** 一轮里 beforeMutate 换成 wrap 包过的 */
  const wrapped = async (wrap: (real: Mutate) => Mutate, body: () => Promise<unknown>) => {
    const { beforeMutate } = CheckpointServiceImpl.prototype;
    const spy = vi.spyOn(CheckpointServiceImpl.prototype, 'beforeMutate').mockImplementation(function (
      this: CheckpointServiceImpl,
      ...args
    ) {
      return wrap(beforeMutate.bind(this))(...args);
    });
    try {
      await disk.turn(body);
    } finally {
      spy.mockRestore();
    }
  };

  it('只读得了它那次改的路径与上级的：各处经最近一次动到那里的读，都回得去', async () => {
    putAll({ a: 'a0', b: 'b0', 'c/k': 'k0' });
    const before = disk.tree();
    await wrapped(
      real => (path, op, files, toPath) => {
        const readable = (at: string) =>
          [path, toPath ?? path].some(each => each.startsWith(at) || at.startsWith(`${each}/`));
        const lstat = async (at: string) => {
          if (!readable(at)) throw Object.assign(new Error('读不得'), { code: 'EACCES' });
          return files.lstat(at);
        };
        return real(path, op, { ...files, lstat }, toPath);
      },
      async () => {
        await disk.files.write('a', '改过');
        await disk.files.move('c', 'd');
        await disk.files.write('b', '改过');
      },
    );
    expect(await disk.rollback()).toEqual({ tree: before, errors: [], conflicts: [] });
  });

  it('一处先后有几次动到它或它的上级：经最近的那一次的读', async () => {
    putAll({ 'd/x': 'x0', 'd/y': 'y0' });
    const by = new Map<string, string>();
    await wrapped(
      real => (path, op, files, toPath) => {
        const lstat = (at: string) => {
          by.set(at, path);
          return files.lstat(at);
        };
        return real(path, op, { ...files, lstat }, toPath);
      },
      async () => {
        await disk.files.write('d/x', '改过');
        await disk.files.move('d', 'e');
        await disk.files.write('e/y', '改过');
        await disk.files.write('n', '新写的');
        by.clear();
      },
    );
    expect(['d/x', 'e/x', 'e/y'].map(path => by.get(disk.at(path)))).toEqual(['d', 'd', 'e/y'].map(disk.at));
  });

  it('新建的目录移进它自己里面，还没报做不成时又改了别的文件：照样改，照样回去', async () => {
    putAll({ 'c/k': 'c0' });
    const before = disk.tree();
    await wrapped(
      real =>
        async (...args) => {
          const report = await real(...args);
          if (args[3] === disk.at('a/x')) await disk.files.write('c/k', '改过');
          return report;
        },
      async () => {
        await disk.files.write('a/k', '新写的');
        await expect(disk.files.move('a', 'a/x')).rejects.toThrow('EINVAL');
      },
    );
    expect(disk.tree()).toEqual({ ...before, 'a/': null, 'a/k': '新写的', 'c/k': '改过' });
    expect(await disk.rollback()).toEqual({ tree: before, errors: [], conflicts: [] });
  });

  it('一轮结束时最后一件还没记完：等它做完再收尾，回滚写回它', async () => {
    disk.put('slow', '原文');
    const writes: Promise<string>[] = [];
    let looking = false;
    await wrapped(
      real => (path, op, files, toPath) => {
        const lstat = async (at: string) => {
          if (at === disk.at('slow') && !looking) {
            looking = true;
            await new Promise(resolve => setTimeout(resolve, 200));
          }
          return files.lstat(at);
        };
        return real(path, op, { ...files, lstat }, toPath);
      },
      async () => {
        await disk.files.write('a', '新写的');
        writes.push(disk.files.write('slow', '改过'));
        await vi.waitFor(() => expect(looking).toBe(true), { interval: 1 });
      },
    );
    await Promise.all(writes);
    expect(await disk.rollback()).toEqual({ tree: { slow: '原文' }, errors: [], conflicts: [] });
  });
});

describe('一批里同时做的', () => {
  /** 起文件工具，一批里的调用与 agent 一样一起发 */
  function fileTools() {
    const tools: Record<string, Omit<RegisteredTool, 'pluginName'>> = {};
    const onRegister = (tool: Omit<RegisteredTool, 'pluginName'>) => {
      tools[tool.definition.function.name] = tool;
    };
    registerFileTools(stubBoundTools({ onRegister }), {
      maxReadSize: 1024,
      maxSearchBytes: 1024,
      maxWriteSize: 1024,
      reach: { forCall: async () => disk.credential } as never,
      sessions: {} as never,
      storage: disk.storage,
    });
    return async (name: string, args: Record<string, string>) => {
      const paths = Object.fromEntries(
        Object.entries(args).map(([key, value]) => [
          key,
          ['path', 'from', 'to'].includes(key) ? disk.at(value) : value,
        ]),
      );
      const context = { sessionId: 's1', approveFor: async () => ({ ok: true }) };
      return JSON.parse((await tools[name].handler(paths, context as never)) as string) as { error?: string };
    };
  }

  type Call = [name: string, args: Record<string, string>];
  it.each<[string, Call, string]>([
    ['追加', ['file_append', { path: 'cur/log', content: '追加的' }], '原文追加的'],
    ['编辑', ['file_edit', { path: 'cur/log', oldText: '原文', newText: '改过的' }], '改过的'],
  ])('经链接%s，同一批里删掉那个链接：写的是链接原先指的文件，原文不丢', async (_name, change, content) => {
    const call = fileTools();
    disk.put('v1/log', '原文');
    for (let i = 0; i < 20; i++) {
      symlinkSync(disk.at('v1'), disk.at('cur'));
      await disk.turn(() => Promise.all([call(...change), call('file_delete', { path: 'cur' })]));
      // 删链接先做完、追加才取落点的，追加照新路径建
      expect([content, '原文']).toContain(disk.tree()['v1/log']);
      expect(await disk.rollback()).toMatchObject({ tree: { 'v1/log': '原文' }, conflicts: [] });
    }
  });

  it('经链接编辑，排着队时链接换了指向：原文从要写的那个文件读，别的文件的内容不写进来', async () => {
    putAll({ 'v1/log': '一', 'v2/log': '二' });
    symlinkSync(disk.at('v1'), disk.at('cur'));
    const call = fileTools();
    let release = () => {};
    const gate = new Promise<void>(resolve => {
      release = resolve;
    });
    await disk.turn(async () => {
      const before = disk.storage.local(disk.credential).writeFile(disk.at('v1/log'), async () => {
        await gate;
        return '一 旧';
      });
      const edit = call('file_edit', { path: 'cur/log', oldText: '旧', newText: '新' });
      // 编辑取好落点、排到前一次写后面：之后才开始的二十次写都做完了，它早排上了
      for (let n = 0; n < 20; n++) await disk.files.write(`别的/${n}`, '');
      command.rm('cur');
      symlinkSync(disk.at('v2'), disk.at('cur'));
      release();
      await Promise.all([before, edit]);
    });
    expect(disk.tree()).toMatchObject({ 'v1/log': '一 新', 'v2/log': '二' });
  });

  const rename: Call = ['file_move', { from: 'src', to: 'lib' }];
  it.each<[string, Call[], Tree[]]>([
    [
      '目录改名、写这个目录里的文件',
      [rename, ['file_write', { path: 'src/index.ts', content: '新的' }]],
      [
        { 'lib/': null, 'lib/index.ts': 'const a = 1', 'src/': null, 'src/index.ts': '新的' },
        { 'lib/': null, 'lib/index.ts': '新的' },
      ],
    ],
    [
      '目录改名、编辑这个目录里的文件',
      [rename, ['file_edit', { path: 'src/index.ts', oldText: '1', newText: '2' }]],
      [
        { 'lib/': null, 'lib/index.ts': 'const a = 1' },
        { 'lib/': null, 'lib/index.ts': 'const a = 2' },
      ],
    ],
    [
      '目录改名、把别处改过的文件移进原目录',
      [rename, ['file_move', { from: 'draft.ts', to: 'src/draft.ts' }]],
      [
        { 'lib/': null, 'lib/index.ts': 'const a = 1', 'src/': null, 'src/draft.ts': '改过的草稿' },
        { 'lib/': null, 'lib/draft.ts': '改过的草稿', 'lib/index.ts': 'const a = 1' },
      ],
    ],
  ])('%s：做完的样子同一件接一件做，回滚回到这一轮之前', async (_name, batch, serial) => {
    const call = fileTools();
    for (let i = 0; i < 20; i++) {
      disk.put('src/index.ts', 'const a = 1');
      const draft = batch.some(([, args]) => args.from === 'draft.ts');
      if (draft) disk.put('draft.ts', '草稿');
      const start = disk.tree();
      await disk.turn(async () => {
        if (draft) await call('file_write', { path: 'draft.ts', content: '改过的草稿' });
        await Promise.all(batch.map(([name, args]) => call(name, args)));
      });
      expect(serial).toContainEqual(disk.tree());
      expect(await disk.rollback()).toEqual({ tree: start, errors: [], conflicts: [] });
    }
  });
});

it('随机的写、建目录、移动、删除，几步同时做，中间夹着命令：回滚都回到这一轮之前，撤销都回到回滚之前', async () => {
  const plain = ['a', 'b', 'd', 'e', 'd/x', 'd/s', 'd/s/z', 'e/x', 'e/s', 'b/s', 'b/s/z'];
  // 折叠后相同、磁盘上是两处的几对
  const paired = ['kı', 'ki', 'kı/x', 'ki/x', 'd', 'd/ı', 'd/i', 'b'];
  const modes = [0o644, 0o755, 0o600, 0o700];
  const contentOf = (path: string) =>
    statSync(disk.at(path), { throwIfNoEntry: false })?.isFile() ? readFileSync(disk.at(path), 'utf-8') : undefined;
  disk.put('a', '');
  const caseless = existsSync(disk.at('A'));
  command.rm('a');
  for (let seed = 1; seed <= 280; seed++) {
    const random = stream(seed);
    const names = seed <= 200 ? plain : paired;
    // 不分大小写的卷上，一部分种子把路径换着大小写写
    const mixed = caseless && random.chance(0.3) && names === plain;
    const pick = () => {
      const name = random.pick(names);
      return mixed && random.chance(0.5) ? name.toUpperCase() : name;
    };
    const isBig = (path: string) => (contentOf(path) ?? '').startsWith(BIG);
    for (const path of seed <= 200 ? ['a', 'b', 'd/x', 'd/s/z', 'e/x'] : ['kı', 'ki/x', 'd/ı', 'd/i', 'b'])
      if (random.chance(0.45)) {
        disk.put(path, `${random.chance(0.3) ? BIG : ''}${path} 原文`);
        chmodSync(disk.at(path), random.pick(modes));
      }
    const log: string[] = [];
    let changed = 0;
    let latest = random.pick(names);
    const step = async (op: 'write' | 'mkdir' | 'move' | 'delete' | 'rmdir') => {
      // 多半接着动上一步动过的
      const [path, to] = [random.chance(0.6) ? latest : pick(), pick()];
      // 没有备份的覆写与删除（大文件、整个目录）回滚如实报，不在这里比
      if ((op === 'write' || op === 'delete') && isBig(path)) return;
      if (op === 'delete' && contentOf(path) === undefined) return;
      const at = log.push(`${op} ${path}${op === 'move' ? ` ${to}` : ''}`) - 1;
      try {
        if (op === 'write') await disk.files.write(path, `第 ${++changed} 次`);
        else if (op === 'move') await disk.files.move(path, to);
        else await disk.files[op](path);
        latest = op === 'move' ? to : path;
        return latest;
      } catch (err) {
        log[at] += `（${(err as Error).message.slice(0, 20)}）`;
      }
    };
    const run = async () => {
      for (let round = 0; round < 8; round++) {
        if (random.chance(0.3)) {
          // 同时做的里没有写与删：先看过大小，轮到时那里可能已经换成了大文件
          const ops = ['move', 'move', 'mkdir', 'rmdir'] as const;
          await Promise.all(Array.from({ length: 2 + random.int(2) }, () => step(random.pick(ops))));
          continue;
        }
        const path = await step(
          random.pick(['write', 'write', 'move', 'move', 'move', 'delete', 'mkdir', 'rmdir'] as const),
        );
        // 命令动刚写过、刚移到的那个文件
        if (path === undefined || contentOf(path) === undefined || isBig(path) || random.chance(0.5)) continue;
        const act = random.pick(['删', '加', '改权限位', '重写'] as const);
        log.push(`命令${act} ${path}`);
        if (act === '加') command.append(path, '，命令加的');
        if (act === '删' || act === '重写') command.rm(path);
        if (act === '重写') command.write(path, '命令重写的');
        if (act === '改权限位' || act === '重写') chmodSync(disk.at(path), random.pick(modes));
      }
    };
    await restored(run, () => `${seed}\n${log.join('\n')}`);
    for (const path of Object.keys(disk.tree())) rmSync(disk.at(path), { recursive: true, force: true });
  }
}, 90_000);
