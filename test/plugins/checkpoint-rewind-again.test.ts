import { chmodSync, existsSync, mkdirSync, renameSync, rmdirSync, rmSync, statSync } from 'node:fs';
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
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
      '目录没移走，要移进它里面的也没移走',
      { 'k/e/f': 'f0', 'k/x': BIG },
      async () => {
        await disk.files.move('k/e', 'd');
        await disk.files.move('k/x', 'd/x');
      },
    ],
    [
      '目录没移走，要在它里面写回的写得了',
      { 'k/e/f/g': 'g0' },
      async () => {
        await disk.files.move('k/e', 'd');
        await disk.files.write('d/f/new', 'new1');
      },
    ],
    [
      '只差大小写的两个名字前后占过同一处，先占着的移走了',
      { 'docs/x': 'x0', 'k/docs/y': 'y0' },
      async () => {
        await disk.files.move('docs', 'old');
        await disk.files.move('k/docs', 'Docs');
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

  it('目录没移走，要移进它里面的写得了：不替它另建一个，原因各报各的，再撤销一次都回去', async () => {
    disk.put('k/e/f', 'f0');
    disk.put('x', 'x0');
    await disk.turn(async () => {
      await disk.files.move('k/e', 'd');
      await disk.files.move('x', 'd/x');
    });
    const done = disk.tree();
    await disk.rollback();
    const before = disk.tree();
    chmodSync(disk.at('k'), 0o555);
    expect(await disk.undo()).toEqual({ tree: before, errors: ['d', 'd/x'], conflicts: [] });
    expect(disk.reasons()).toEqual([
      expect.stringContaining('EACCES'),
      `没有写回：上级目录没有移回，还在 ${disk.at('k/e')}`,
    ]);
    chmodSync(disk.at('k'), 0o755);
    expect(await disk.undo()).toEqual({ tree: done, ...none });
  });

  it.each([
    's',
    'f',
  ])('移走一个目录，再把它里面的 %s 移回原处；撤销时它移不走：再撤销一次，移回的不被它带走', async name => {
    disk.put('d/s/z', 'z');
    disk.put('d/f', 'f');
    await disk.turn(() => disk.files.move('d', 'p/e').then(() => disk.files.move(`p/e/${name}`, `d/${name}`)));
    const done = disk.tree();
    await disk.rollback();
    chmodSync(disk.at('d'), 0o555);
    expect((await disk.undo()).errors).toEqual(['p/e', 'd']);
    chmodSync(disk.at('d'), 0o755);
    expect(await disk.undo()).toEqual({ tree: done, ...none });
  });

  it('有一处的备份已经不在了：写明回不来，不留着等下一次；写不了的照样留着，再撤销一次', async () => {
    for (const path of ['a', 'b', 'd/x']) disk.put(path, '原样');
    await disk.turn(async () => {
      for (const path of ['a', 'b', 'd/x']) await disk.files.write(path, '改过');
    });
    await disk.rollback();
    const manifest = () => disk.svc.getManifest('s1', 't1');
    const { blob } = (await manifest())!.undo!.items.find(({ home }) => home === disk.at('a'))!;
    await disk.storage.delete(`data:/checkpoints/s1/t1/undo/blobs/${blob}`);

    chmodSync(disk.at('d'), 0o555);
    const { tree, errors } = await disk.undo();
    chmodSync(disk.at('d'), 0o755);
    expect([tree, errors]).toEqual([{ a: '原样', b: '改过', 'd/': null, 'd/x': '原样' }, ['a', 'd/x']]);
    expect(disk.reasons()[0]).toBe('备份已经不在了，回不来');
    expect(await disk.undo()).toEqual({ tree: { a: '原样', b: '改过', 'd/': null, 'd/x': '改过' }, ...none });
    expect((await manifest())!.undo).toBeUndefined();
  });

  it('没移走的目录里，太大没有备份、写不回的只报一次', async () => {
    disk.put('d/f', 'f');
    await disk.turn(() => disk.files.move('d', 'p/e').then(() => disk.files.write('d/big', BIG)));
    await disk.rollback();
    chmodSync(disk.at('d'), 0o555);
    expect((await disk.undo()).errors).toEqual(['d/big', 'p/e', 'd']);
    chmodSync(disk.at('d'), 0o755);
    expect(await disk.undo()).toEqual({ tree: { 'd/': null, 'p/': null, 'p/e/': null, 'p/e/f': 'f' }, ...none });
  });

  it('目录没建回来的，要在它里面写回的报的也是写不了', async () => {
    disk.put('k/x', 'x0');
    await disk.turn(() => disk.files.write('k/d/f', 'f1'));
    await disk.rollback();
    chmodSync(disk.at('k'), 0o555);
    expect((await disk.undo()).errors).toEqual(['k/d', 'k/d/f']);
    chmodSync(disk.at('k'), 0o755);
    expect(disk.reasons()).toEqual([expect.stringContaining('EACCES'), expect.stringContaining('EACCES')]);
  });

  it('移到过的目录主人改过大小写，照备份写在了那里、旧的一份删不掉：再撤销时不当成改过的', async ctx => {
    disk.put('k/y', 'y0');
    disk.put('Docs/z', 'z0');
    if (!existsSync(disk.at('DOCS'))) return ctx.skip();
    await disk.turn(async () => {
      await disk.files.write('k/y', 'y1');
      await disk.files.move('k/y', 'Docs/x');
    });
    await disk.rollback();
    renameSync(disk.at('Docs'), disk.at('docs'));
    const { first, second } = await twice('k');
    expect(first).toMatchObject({ errors: ['k/y'], conflicts: [] });
    expect(second).toEqual({ tree: { 'docs/': null, 'docs/x': 'y1', 'docs/z': 'z0', 'k/': null }, ...none });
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
    [
      '移回来的目录里，改过的文件读不出',
      async () => {
        await disk.files.write('d/x', '改过');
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

  it('那一轮分两次撤销完、有一处之后又被改过没撤成的：能执行', async () => {
    await three();
    await disk.chat('t4', () => disk.files.write('d/x', 'x4').then(() => disk.files.write('b', 'b4')));
    await disk.rollbackTurn('t4');
    disk.put('b', '手改的');
    mkdirSync(disk.at('d'));
    chmodSync(disk.at('d'), 0o555);
    expect(await disk.undoTurn('t4')).toMatchObject({ errors: ['d/x'], conflicts: ['b'] });
    chmodSync(disk.at('d'), 0o755);
    expect((await disk.undoTurn('t4')).errors).toEqual([]);
    expect((await disk.previewFrom('t1', 'code')).complete).toBe(true);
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

describe('单独回滚过的一轮，它建过、删过、移走过的目录里还有后面一轮的', () => {
  const steps: Record<string, () => Promise<unknown>> = {
    建目录: () => disk.files.mkdir('d/e'),
    写进去: () => disk.files.write('d/e/x', 'x'),
    '写进去，目录改名': () => disk.files.write('d/e/x', 'x').then(() => disk.files.move('d', 'f')),
    删空目录: () => disk.files.rmdir('空的'),
    给空目录改名: () => disk.files.move('空的', 'f'),
    又改一次: () => disk.files.move('f', 'g'),
    在改过名的里面建: () => disk.files.mkdir('g/k'),
    在空目录里写: () => disk.files.write('空的/y', 'y').then(() => disk.files.mkdir('空的/k')),
    里面的各样都动: async () => {
      await disk.files.write('f/y', '改过');
      await disk.files.write('f/n', '新的');
      await disk.files.rmdir('f/k');
    },
    里面建目录: () => disk.files.mkdir('f/k'),
    建的里面写: () => disk.files.write('f/k/x', 'x'),
    '建的里面写，再移走': () => disk.files.write('f/k/x', 'x').then(() => disk.files.move('f/k', 'z')),
    '移走它建的，再删': () => disk.files.move('d/e', 'g').then(() => disk.files.rmdir('g')),
    里面的删掉: () => disk.files.delete('f/y'),
    里面的移走: () => disk.files.move('f/y', 'z'),
    写进删掉的: () => disk.files.write('空的/x', 'x'),
    重建删掉的: () => disk.files.mkdir('空的'),
    不碰它们: async () => {},
    删它建的: () => disk.files.rmdir('d/e'),
    移走上级: () => disk.files.move('d', 'g'),
    移走它建的: () => disk.files.move('d/e', 'g'),
  };
  /** 一轮做一件 */
  const run = async (...names: string[]) => {
    disk.put('a', 'a0');
    mkdirSync(disk.at('空的'));
    for (const [i, name] of names.entries()) await disk.chat(`t${i + 1}`, steps[name]);
  };
  const start = { a: 'a0', '空的/': null };
  /** 单独回滚 t1，有人再做 act；同一毫秒里开始 t2，做 body：也是先回滚的 */
  const rollbackThen = async (body: () => Promise<unknown>, act = () => {}) => {
    const clock = vi.spyOn(Date, 'now').mockReturnValue(Date.now());
    await disk.rollbackTurn('t1');
    act();
    await disk.chat('t2', () => {
      clock.mockRestore();
      return body();
    });
  };

  it.each([
    [['建目录', '写进去'], ['t1']],
    [['建目录', '写进去，目录改名'], ['t1']],
    [['删空目录', '写进删掉的'], ['t1']],
    [
      ['删空目录', '重建删掉的', '写进删掉的'],
      ['t1', 't2'],
    ],
    [
      ['建目录', '删它建的', '建目录'],
      ['t1', 't2'],
    ],
    [
      ['给空目录改名', '又改一次', '在改过名的里面建'],
      ['t2', 't1'],
    ],
    ...['里面的各样都动', '里面的删掉', '里面的移走'].map((then): [string[], string[]] => [
      ['在空目录里写', '给空目录改名', then],
      ['t2', 't3'],
    ]),
    ...[['t1', 't2'], ['t2', 't1'], ['t1']].map((alone): [string[], string[]] => [
      ['给空目录改名', '里面建目录', '建的里面写'],
      alone,
    ]),
    [
      ['给空目录改名', '里面建目录', '建的里面写，再移走'],
      ['t1', 't2'],
    ],
  ])('%j，单独回滚 %j，再从第一轮回滚到会话末尾：同第一轮之前一样；撤销回到这次回滚之前', async (names, alone) => {
    await run(...names);
    for (const turn of alone) expect(await disk.rollbackTurn(turn)).toMatchObject(none);
    const before = disk.tree();
    const messages = names.map((_, i) => `t${i + 1}`);
    expect(await disk.rollbackFrom('t1', 'code')).toEqual({ complete: true, tree: start, messages, ...none });
    expect(await disk.undoFrom()).toEqual({ tree: before, ...none });
  });

  it.each([
    [['建目录', '写进去']],
    [['删空目录', '写进删掉的']],
    [['建目录', '删它建的']],
    [['建目录', '移走它建的']],
    [['建目录', '移走上级']],
  ])('%j，两轮先后单独回滚：同第一轮之前一样', async names => {
    await run(...names);
    await disk.rollbackTurn('t1');
    expect(await disk.rollbackTurn('t2')).toEqual({ tree: start, ...none });
  });

  it('回滚时什么都没动的一轮：不列能撤销，也撤销不了；后面一轮撤走之后能再回滚', async () => {
    await run('建目录', '写进去');
    const undoable = async () => (await disk.svc.turns('chat')).filter(({ undo }) => undo).map(({ turnId }) => turnId);
    expect(await disk.rollbackTurn('t1')).toMatchObject(none);
    expect(await undoable()).toEqual([]);
    expect((await disk.undoTurn('t1')).errors).toEqual(['']);
    rmSync(disk.at('d/e/x'));
    expect(await disk.rollbackTurn('t1')).toEqual({ tree: start, ...none });
    expect(await undoable()).toEqual(['t1']);
  });

  it('给目录改名的一轮回滚、撤销过，那之后新跑的一轮改里面的文件；再先后回滚这两轮：同第一轮之前一样', async () => {
    disk.put('d/x', 'x0');
    await disk.chat('t1', () => disk.files.move('d', 'k'));
    await disk.rollbackTurn('t1');
    await disk.undoTurn('t1');
    await disk.chat('t2', () => disk.files.write('k/x', 'x2'));
    await disk.rollbackTurn('t1');
    expect(await disk.rollbackTurn('t2')).toEqual({ tree: { 'd/': null, 'd/x': 'x0' }, ...none });
  });

  it('撤销时有一处之后又被改过、没撤成的一轮算撤销过：再回滚后面一轮，它建的目录留着', async () => {
    disk.put('a', 'a0');
    await disk.chat('t1', () => disk.files.mkdir('d').then(() => disk.files.write('a', 'a1')));
    await disk.chat('t2', () => disk.files.write('d/x', 'x'));
    await disk.rollbackTurn('t1');
    disk.put('a', '手改的');
    expect((await disk.undoTurn('t1')).conflicts).toEqual(['a']);
    expect(await disk.rollbackTurn('t2')).toEqual({ tree: { a: '手改的', 'd/': null }, ...none });
  });

  it('时钟往回拨过之后，目录改名的一轮单独回滚，下一轮在改过的名下新建，再单独回滚：新建的删掉，原来的不动', async () => {
    disk.put('d/x', '原有的');
    const clock = vi.spyOn(Date, 'now').mockReturnValue(Date.now() + 60_000);
    await disk.svc.runTurn('t0', '另一个会话', () => disk.files.write('w', 'w'));
    clock.mockRestore();
    await disk.chat('t1', () => disk.files.move('d', 'e'));
    await disk.rollbackTurn('t1');
    await disk.chat('t2', () => disk.files.write('e/x', '新建的'));
    expect(await disk.rollbackTurn('t2')).toEqual({ tree: { 'd/': null, 'd/x': '原有的', w: 'w' }, ...none });
  });

  it('删掉一个目录里的空目录，再与另一个目录互换名字，下一轮在原处又建了写进去，两轮先后单独回滚：同第一轮之前一样', async () => {
    mkdirSync(disk.at('p/k'), { recursive: true });
    disk.put('q/y', 'y');
    await disk.chat('t1', async () => {
      await disk.files.rmdir('p/k');
      for (const [from, to] of [
        ['p', 'r'],
        ['q', 'p'],
        ['r', 'q'],
      ])
        await disk.files.move(from, to);
    });
    await disk.chat('t2', () => disk.files.write('p/k/x', 'x'));
    expect(await disk.rollbackTurn('t1')).toMatchObject(none);
    expect(await disk.rollbackTurn('t2')).toEqual({
      tree: { 'p/': null, 'p/k/': null, 'q/': null, 'q/y': 'y' },
      ...none,
    });
  });

  it('改名的一轮先回滚了，之后的一轮照新的样子记：再改一次名、在里面建的，回滚时在改过的名字里删', async () => {
    await run('给空目录改名');
    await rollbackThen(() => steps.给空目录改名().then(steps.里面建目录));
    mkdirSync(disk.at('空的/k'), { recursive: true });
    expect(await disk.rollbackTurn('t2')).toEqual({
      tree: { a: 'a0', 'f/': null, '空的/': null, '空的/k/': null },
      errors: [],
      conflicts: ['空的'],
    });
  });

  it('改名的一轮先回滚了，移回的目录里下一轮建过一个，之后的一轮写进去：都回滚了，同改名之前一样', async () => {
    await run('给空目录改名', '里面建目录');
    await disk.rollbackTurn('t1');
    await disk.chat('t3', () => disk.files.write('空的/k/x', 'x'));
    for (const turn of ['t2', 't3']) expect(await disk.rollbackTurn(turn)).toMatchObject(none);
    expect(disk.tree()).toEqual(start);
  });

  it('目录改名，下一轮删掉它里面原有的空目录，再下一轮在那里写，三轮先后单独回滚：那个空目录留着', async () => {
    mkdirSync(disk.at('d/e'), { recursive: true });
    await disk.chat('t1', () => disk.files.move('d', 'f'));
    await disk.chat('t2', () => disk.files.rmdir('f/e'));
    await disk.chat('t3', () => disk.files.write('f/e/x', 'x'));
    for (const turn of ['t1', 't2', 't3']) expect(await disk.rollbackTurn(turn)).toMatchObject(none);
    expect(disk.tree()).toEqual({ 'd/': null, 'd/e/': null });
  });

  it('删掉空目录，下一轮把另一个目录移到那里，两轮先后单独回滚：空目录照原来的权限位建回', async () => {
    mkdirSync(disk.at('空的'));
    chmodSync(disk.at('空的'), 0o700);
    disk.put('d/x', 'x');
    await disk.chat('t1', () => disk.files.rmdir('空的'));
    await disk.chat('t2', () => disk.files.move('d', '空的'));
    await disk.rollbackTurn('t1');
    expect(await disk.rollbackTurn('t2')).toEqual({ tree: { 'd/': null, 'd/x': 'x', '空的/': null }, ...none });
    expect(statSync(disk.at('空的')).mode & 0o777).toBe(0o700);
  });

  it('写不了、一处都没动的一轮不算回滚过：再回滚后面一轮，它建的目录留着；写得了之后再回滚它', async () => {
    disk.put('k/a', 'a0');
    await disk.chat('t1', () => disk.files.mkdir('d').then(() => disk.files.write('k/a', 'a1')));
    await disk.chat('t2', () => disk.files.write('d/x', 'x'));
    chmodSync(disk.at('k'), 0o555);
    expect((await disk.rollbackTurn('t1')).errors).toEqual(['k/a']);
    chmodSync(disk.at('k'), 0o755);
    expect(await disk.rollbackTurn('t2')).toEqual({ tree: { 'd/': null, 'k/': null, 'k/a': 'a1' }, ...none });
    expect(await disk.rollbackTurn('t1')).toEqual({ tree: { 'k/': null, 'k/a': 'a0' }, ...none });
  });

  it.each<[string, () => Promise<unknown>, string[]?]>([
    ['移走它的上级，再把另一个目录移到那里', () => disk.files.move('p', 'q').then(() => disk.files.move('d', 'p/k'))],
    ['在那里写一个文件', () => disk.files.delete('p/a').then(() => disk.files.write('p/k', 'k')), ['p/k']],
    ['把另一个目录移到那里再删掉', () => disk.files.move('d', 'p/k').then(() => disk.files.rmdir('p/k'))],
    [
      '把命令建的目录移到那里',
      async () => {
        await disk.files.mkdir('c');
        await disk.files.rmdir('c');
        mkdirSync(disk.at('c'));
        await disk.files.move('c', 'p/k');
      },
    ],
    [
      '把有人建在那里的移走又移回来',
      async () => {
        mkdirSync(disk.at('p/k'));
        await disk.files.move('p/k', 'c');
        await disk.files.move('c', 'p/k');
      },
    ],
  ])('删掉空目录，下一轮%s，两轮先后单独回滚：空目录在', async (_what, then, conflicts = []) => {
    for (const path of ['p/k', 'd']) mkdirSync(disk.at(path), { recursive: true });
    disk.put('p/a', 'a');
    await disk.chat('t1', () => disk.files.rmdir('p/k'));
    await disk.chat('t2', then);
    expect(await disk.rollbackTurn('t1')).toMatchObject({ errors: [], conflicts });
    expect(await disk.rollbackTurn('t2')).toEqual({
      tree: { 'p/': null, 'p/a': 'a', 'p/k/': null, 'd/': null },
      ...none,
    });
  });

  it('建目录，下一轮移走再删掉，之后有人在移到的那里建了一个，两轮先后单独回滚：不动那一个', async () => {
    await run('建目录', '移走它建的，再删');
    mkdirSync(disk.at('g'));
    await disk.rollbackTurn('t1');
    expect(await disk.rollbackTurn('t2')).toEqual({ tree: { ...start, 'g/': null }, ...none });
  });

  it('那个目录后来空了，回滚没往里放过东西的一轮：不动它', async () => {
    await run('建目录', '写进去', '不碰它们');
    await disk.rollbackTurn('t1');
    rmSync(disk.at('d/e/x'));
    expect((await disk.rollbackTurn('t3')).tree).toEqual({ ...start, 'd/': null, 'd/e/': null });
  });

  it.each<[string, () => Promise<unknown>, Record<string, null>]>([
    [
      '删掉重建',
      async () => {
        rmdirSync(disk.at('d/e'));
        await disk.files.mkdir('d/e');
      },
      {},
    ],
    [
      '移走、有人在那里另建',
      async () => {
        await disk.files.move('d/e', 'g');
        mkdirSync(disk.at('d/e'));
      },
      { 'g/': null },
    ],
  ])('中间没回滚的一轮把它%s的：不删', async (_what, body, more) => {
    await disk.chat('t1', () => disk.files.mkdir('d/e'));
    await disk.chat('t2', body);
    await disk.chat('t3', () => disk.files.write('d/e/x', 'x'));
    await disk.rollbackTurn('t1');
    expect((await disk.rollbackTurn('t3')).tree).toEqual({ 'd/': null, 'd/e/': null, ...more });
  });

  it.each<[string, string, () => void, Record<string, null>]>([
    [
      '建目录',
      '写进去',
      () => mkdirSync(disk.at('d/e'), { recursive: true }),
      { '空的/': null, 'd/': null, 'd/e/': null },
    ],
    ['删空目录', '写进删掉的', () => rmdirSync(disk.at('空的')), {}],
  ])('%s，回滚时已经复原，之后有人又改了它，下一轮%s：回滚下一轮只回到它之前', async (first, then, act, after) => {
    await run(first);
    await rollbackThen(steps[then], act);
    expect(await disk.rollbackTurn('t2')).toEqual({ tree: { a: 'a0', ...after }, ...none });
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
    [
      '往她新建的文件里追加，她再移走：不删',
      {},
      async () => {
        await disk.files.write('log', '开头');
        disk.put('log', BIG);
        await disk.files.move('log', 'step');
        await disk.files.move('step', 'out');
      },
      { out: BIG },
    ],
    [
      '往她改过的文件里追加，她再移走：不盖掉，原处按备份写回',
      { log: '原来的' },
      async () => {
        await disk.files.write('log', '改过');
        disk.put('log', BIG);
        await disk.files.move('log', 'out');
      },
      { log: '原来的', out: BIG },
    ],
  ])('%s，写明原因', async (_name, before, body, after) => {
    for (const [path, content] of Object.entries(before)) disk.put(path, content);
    await disk.turn(body);
    expect(await disk.rollback()).toEqual({ tree: after, errors: ['out'], conflicts: [] });
    expect(disk.reasons()).toEqual([KEPT]);
  });

  it('留在顶着删掉的空目录的那一个里：只报这一份，目录就用那一个，不报', async () => {
    disk.put('d/x', 'x0');
    disk.put('f', 'f0');
    await disk.turn(async () => {
      await disk.files.move('d/x', 'y');
      await disk.files.rmdir('d');
      await disk.files.mkdir('d');
      await disk.files.move('f', 'd/out');
      disk.put('d/out', BIG);
    });
    const tree = { 'd/': null, 'd/out': BIG, 'd/x': 'x0', f: 'f0' };
    expect(await disk.rollback()).toEqual({ tree, errors: ['d/out'], conflicts: [] });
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
      // 命令改大过、她又整份写过的，算她写的
      await disk.files.write('log', '开头');
      disk.put('log', BIG);
      await disk.files.move('log', 'log2');
      await disk.files.write('log2', `${BIG}她写的`);
    });
    expect(await disk.rollback()).toEqual({ tree: {}, ...none });
  });
});
