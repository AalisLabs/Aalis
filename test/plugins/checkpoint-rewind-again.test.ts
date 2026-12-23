import { chmodSync, mkdirSync, renameSync } from 'node:fs';
import { afterEach, beforeEach, describe, expect, it } from 'vitest';
import { realDiskCheckpoint } from '../fixtures/real-disk-checkpoint.js';

// ════════════════════════════════════════════════════════════
// 真磁盘上，一次没做全或做过一次之后再来：撤销时有几处写不了、看不了，好了之后再撤销一次；单独回滚过一轮，再从更早的一轮回滚到会话末尾。
// ════════════════════════════════════════════════════════════

let disk: Awaited<ReturnType<typeof realDiskCheckpoint>>;
beforeEach(async () => {
  disk = await realDiskCheckpoint();
});
afterEach(async () => {
  await disk.close();
});

const none = { errors: [], conflicts: [] };
/** 超过备份上限的内容 */
const BIG = 'B'.repeat(3000);

describe('撤销时有几处写不了', () => {
  /** 锁上目录撤销一次，打开之后做 then，再撤销一次 */
  async function twice(locked: string, then: () => void = () => {}) {
    chmodSync(disk.at(locked), 0o555);
    const first = await disk.undo();
    chmodSync(disk.at(locked), 0o755);
    then();
    return { first, second: await disk.undo() };
  }

  it('改过的、删过的、移过的、建过的：写得了的先回去，写不了的留着，再撤销一次全回去', async () => {
    for (const [path, content] of Object.entries({ a: 'a0', 'd/x': 'x0', 'd/y': 'y0', 'd/z': 'z0', 'd/e/v': 'v0' }))
      disk.put(path, content);
    await disk.turn(async () => {
      await disk.files.write('a', 'a1');
      await disk.files.write('d/x', 'x1');
      await disk.files.delete('d/y');
      await disk.files.move('d/z', 'z');
      await disk.files.move('d/e', 'e');
      await disk.files.write('d/new/w', 'w1');
    });
    const done = disk.tree();
    expect(await disk.rollback()).toMatchObject(none);

    const { first, second } = await twice('d');
    expect(first.tree).toMatchObject({ a: 'a1', 'd/x': 'x0', 'd/y': 'y0' });
    expect(first.errors.length).toBeGreaterThan(0);
    expect(second).toEqual({ tree: done, ...none });
  });

  it('撤销过一次、还有没做成的：不能再回滚文件，先撤销完', async () => {
    disk.put('d/x', 'x0');
    await disk.turn(() => disk.files.write('d/x', 'x1'));
    await disk.rollback();
    chmodSync(disk.at('d'), 0o555);
    expect((await disk.undo()).errors).toEqual(['d/x']);
    expect((await disk.rollback()).errors).toEqual(['']);
    chmodSync(disk.at('d'), 0o755);
    expect(await disk.undo()).toEqual({ tree: { 'd/': null, 'd/x': 'x1' }, ...none });
    // 撤销完了，再回滚得了
    expect((await disk.rollback()).tree['d/x']).toBe('x0');
  });

  it('两次撤销之间主人改过还没撤销的一处：不盖掉，列进改过的；已经撤销好的不再列', async () => {
    for (const path of ['a', 'd/x', 'd/y']) disk.put(path, '原样');
    await disk.turn(async () => {
      for (const path of ['a', 'd/x', 'd/y']) await disk.files.write(path, '改过');
    });
    await disk.rollback();
    const { second } = await twice('d', () => {
      disk.put('a', '主人存的');
      disk.put('d/x', '主人存的');
    });
    expect(second).toEqual({
      tree: { a: '主人存的', 'd/': null, 'd/x': '主人存的', 'd/y': '改过' },
      errors: [],
      conflicts: ['d/x'],
    });
  });

  it('移回来的那份主人先改过，移到过的目录又写不了：再撤销时照样不动他改的，移到过的那里按备份写回', async () => {
    disk.put('b', 'b0');
    disk.put('d/k', 'k0');
    await disk.turn(() => disk.files.move('b', 'd/c'));
    await disk.rollback();
    disk.put('b', '主人存的');
    const { first, second } = await twice('d');
    expect(first).toMatchObject({ errors: ['d/c'], conflicts: ['b'] });
    expect(second).toEqual({
      tree: { b: '主人存的', 'd/': null, 'd/c': 'b0', 'd/k': 'k0' },
      errors: [],
      conflicts: ['b'],
    });
  });

  // 第一次撤销里别的几处照样动过：没做成的那几处要按动过之后的样子接着做
  it.each<[string, Record<string, string>, () => Promise<unknown>]>([
    [
      '建回来的目录里还有没移走的',
      { 'd/x': 'x0', 'k/z': 'z0' },
      async () => {
        await disk.files.move('d/x', 'k/y');
        await disk.files.rmdir('d');
      },
    ],
    [
      '装着它的目录先移走了',
      { 'd/y': 'y0', 'k/z': 'z0' },
      async () => {
        await disk.files.move('d', 'e');
        await disk.files.move('e/y', 'k/y');
      },
    ],
    [
      '占着它要去的地方的目录先移走了',
      { 'd/f': 'f0', 'k/w': BIG },
      async () => {
        await disk.files.move('d', 'e');
        await disk.files.move('k/w', 'd');
      },
    ],
    [
      '占着它要去的地方的目录先删掉了',
      { 'd/x': 'x0', 'k/w': BIG },
      async () => {
        await disk.files.move('d/x', 'y');
        await disk.files.rmdir('d');
        await disk.files.move('k/w', 'd');
      },
    ],
    [
      '目录没移走，先替它里面的建了一个空的',
      { 'k/e/f': 'f0', 'k/x': BIG },
      async () => {
        await disk.files.move('k/e', 'd');
        await disk.files.move('k/x', 'd/x');
      },
    ],
  ])('%s：再撤销一次全回去', async (_what, before, body) => {
    for (const [path, content] of Object.entries(before)) disk.put(path, content);
    await disk.turn(body);
    const done = disk.tree();
    expect(await disk.rollback()).toMatchObject(none);
    const { first, second } = await twice('k');
    expect(first.errors.length).toBeGreaterThan(0);
    expect(second).toEqual({ tree: done, ...none });
  });
});

describe.skipIf(process.getuid?.() === 0)('撤销时有几处看不了，看得了之后再撤销一次：全回去', () => {
  it.each<[string, () => Promise<unknown>, string, number]>([
    ['移回来的文件读不出', () => disk.files.move('b', 'c'), 'b', 0o644],
    ['移到过的目录进不去', () => disk.files.move('b', 'd/c'), 'd', 0o755],
    [
      '移回来的目录里，放回来的文件读不出',
      async () => {
        await disk.files.delete('d/x');
        await disk.files.move('d', 'e');
      },
      'd/x',
      0o644,
    ],
  ])('%s', async (_what, body, locked, mode) => {
    for (const path of ['b', 'd/k', 'd/x']) disk.put(path, '原样');
    await disk.turn(body);
    const done = disk.tree();
    expect(await disk.rollback()).toMatchObject(none);
    chmodSync(disk.at(locked), 0);
    // 样子也看不了：只看报出来的
    await expect(disk.undo()).rejects.toThrow('EACCES');
    chmodSync(disk.at(locked), mode);
    expect(disk.reasons()[0]).toContain('EACCES');
    expect(await disk.undo()).toEqual({ tree: done, ...none });
  });
});

describe('单独回滚过的一轮，再从更早的一轮回滚到会话末尾', () => {
  const three = async () => {
    disk.put('a', 'a0');
    disk.put('b', 'b0');
    await disk.chat('t1', () => disk.files.write('a', 'a1'));
    await disk.chat('t2', () => disk.files.write('b', 'b2'));
    await disk.chat('t3', () => disk.files.write('c', 'c3'));
  };

  it('那一轮的文件不再动，别的照样回去；撤销回到这次回滚之前，那一轮的另外撤销', async () => {
    await three();
    expect(await disk.rollbackTurn('t2')).toMatchObject(none);
    const before = disk.tree();
    expect(await disk.previewFrom('t1', 'code-and-chat')).toEqual({ complete: true, fileCount: 2 });
    expect(await disk.rollbackFrom('t1', 'code-and-chat')).toEqual({
      complete: true,
      tree: { a: 'a0', b: 'b0' },
      messages: [],
      ...none,
    });
    expect(await disk.undoFrom()).toEqual({ tree: before, ...none });
    expect(await disk.undoTurn('t2')).toEqual({ tree: { a: 'a1', b: 'b2', c: 'c3' }, ...none });
  });

  it('那一轮只撤销了一部分的：预览说不能执行，撤销完了就能', async () => {
    await three();
    await disk.chat('t4', () => disk.files.write('d/x', 'x4').then(() => disk.files.write('b', 'b4')));
    await disk.rollbackTurn('t4');
    const complete = async () => (await disk.previewFrom('t1', 'code')).complete;
    expect(await complete()).toBe(true);
    mkdirSync(disk.at('d'));
    chmodSync(disk.at('d'), 0o555);
    const { tree, errors } = await disk.undoTurn('t4');
    chmodSync(disk.at('d'), 0o755);
    expect([tree.b, errors, await complete()]).toEqual(['b4', ['d/x'], false]);
    expect(await disk.undoTurn('t4')).toMatchObject(none);
    expect(await complete()).toBe(true);
  });

  it('那一轮只回去了一部分的：预览就说不能执行，什么都不动', async () => {
    await three();
    await disk.chat('t4', () => disk.files.write('b', 'b4').then(() => disk.files.write('d', 'd4')));
    disk.put('b', '主人存的');
    expect((await disk.rollbackTurn('t4')).conflicts).toEqual(['b']);
    const before = disk.tree();
    expect(await disk.rollbackFrom('t1', 'code')).toMatchObject({ complete: false, tree: before, errors: [''] });
  });
});

describe('命令换过、改过她写的一份，超过备份上限', () => {
  const KEPT = '命令换过或改过它，太大备份不了，没有盖掉也没有删掉';

  it.each<[string, Record<string, string>, () => Promise<unknown>, Record<string, string | null>]>([
    [
      '原有的大文件换到她新建的路径上：不删',
      { data: BIG },
      async () => {
        await disk.files.write('out', '占位');
        renameSync(disk.at('data'), disk.at('out'));
      },
      { out: BIG },
    ],
    [
      '原有的大文件换到她改过的路径上：不盖掉',
      { data: BIG, out: '原来的' },
      async () => {
        await disk.files.write('out', '改过');
        renameSync(disk.at('data'), disk.at('out'));
      },
      { out: BIG },
    ],
    [
      '往她新建的文件里追加：不删',
      {},
      async () => {
        await disk.files.write('out', '开头');
        disk.put('out', BIG);
      },
      { out: BIG },
    ],
    [
      '换到她移过去的路径上：不删，原处按备份写回',
      { data: BIG, from: '原来的' },
      async () => {
        await disk.files.move('from', 'out');
        renameSync(disk.at('data'), disk.at('out'));
      },
      { from: '原来的', out: BIG },
    ],
  ])('%s，写明原因', async (_name, before, body, after) => {
    for (const [path, content] of Object.entries(before)) disk.put(path, content);
    await disk.turn(body);
    expect(await disk.rollback()).toEqual({ tree: after, errors: ['out'], conflicts: [] });
    expect(disk.reasons()).toEqual([KEPT]);
  });

  it('她自己写的大文件照删，命令换上去的小文件照样盖掉、删掉', async () => {
    disk.put('small', '小');
    await disk.turn(async () => {
      await disk.files.write('big', BIG);
      await disk.files.write('moved', BIG);
      await disk.files.move('moved', 'big2');
      await disk.files.write('out', '占位');
      renameSync(disk.at('small'), disk.at('out'));
    });
    expect(await disk.rollback()).toEqual({ tree: {}, ...none });
  });
});
