import {
  chmodSync,
  existsSync,
  mkdirSync,
  mkdtempSync,
  readdirSync,
  readFileSync,
  realpathSync,
  renameSync,
  rmSync,
  writeFileSync,
} from 'node:fs';
import { tmpdir } from 'node:os';
import { dirname, join } from 'node:path';
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import { checkpoint } from '../../packages/api-checkpoint/src/index.js';
import { hooks } from '../../packages/api-hooks/src/index.js';
import { type MemoryService, memory } from '../../packages/api-memory/src/index.js';
import { storage } from '../../packages/api-storage/src/index.js';
import { App, services } from '../../packages/core/src/index.js';
import checkpointPlugin from '../../packages/plugin-checkpoint/src/index.js';
import { Ledger } from '../../packages/plugin-checkpoint/src/ledger.js';
import memoryInMemoryPlugin from '../../packages/plugin-memory-inmemory/src/index.js';
import sessionSettingsPlugin from '../../packages/plugin-session-settings/src/index.js';
import storageLocalPlugin from '../../packages/plugin-storage-local/src/index.js';
import { toSource } from '../../packages/schema-i18n/src/index.js';
import { CREDENTIAL, makeCheckpointService } from '../fixtures/checkpoint-disk.js';
import { provideHostPaths } from '../fixtures/host-paths.js';
import { registerHubs } from '../fixtures/hubs.js';
import { fullCredential } from '../fixtures/reach.js';
import { realDiskCheckpoint, type Tree } from '../fixtures/real-disk-checkpoint.js';
import { deferred } from '../helpers/deferred.js';
import { pluginsSettled } from '../helpers/plugins-settled.js';
import { silentLogger } from '../helpers/silent-logger.js';

// ════════════════════════════════════════════════════════════
// 几件事赶在一起：回滚做到一半主人又存了文件；一轮结束时一次写还没落盘；清检查点时有回合在跑、有回滚在做；只清消息历史时范围回滚
// 的恢复记录还留着；停用时回滚还在做。
// ════════════════════════════════════════════════════════════

afterEach(() => vi.restoreAllMocks());

const { record } = Ledger.prototype;
/** 记下每一次改动之后、改动做之前调 after，给它改的路径 */
const onRecorded = (after: (path: string) => unknown) =>
  vi.spyOn(Ledger.prototype, 'record').mockImplementation(async function (this: Ledger, ...args) {
    const report = await record.apply(this, args);
    await after(args[1]);
    return report;
  });

/** 每一次改动做完、报给检查点之后调 after，给它做的是哪种改动、改动之后在的路径 */
const onDone = (after: (op: string, path: string) => void) =>
  vi.spyOn(Ledger.prototype, 'record').mockImplementation(async function (this: Ledger, ...args) {
    const report = await record.apply(this, args);
    return async outcome => {
      await report(outcome);
      after(args[2], args[3] ?? args[1]);
    };
  });

describe('真磁盘', () => {
  let disk: Awaited<ReturnType<typeof realDiskCheckpoint>>;
  beforeEach(async () => {
    disk = await realDiskCheckpoint();
  });
  afterEach(() => disk.close());
  const files = () => disk.files;

  /** 回滚做第一件改动（给了 at 的是动到 at）时，主人做 meanwhile */
  async function rollbackWhile(meanwhile: () => void, at?: string) {
    const spy = onRecorded(path => {
      if (at !== undefined && path !== disk.at(at)) return;
      spy.mockRestore();
      meanwhile();
    });
    return disk.rollback();
  }

  describe.each(['之前', '做到一半时'])('主人在回滚%s又动了', when => {
    it.each<[string, Tree, () => Promise<unknown>, () => void, Tree, string[], string[]?]>([
      [
        '改过的文件存了一次：不动它',
        { b: 'b0' },
        () => files().write('b', 'b1'),
        () => disk.put('b', '主人存的'),
        { b: '主人存的' },
        ['b'],
      ],
      ['改过的文件删掉了：不写回', { b: 'b0' }, () => files().write('b', 'b1'), () => rmSync(disk.at('b')), {}, ['b']],
      [
        '新建的文件存了一次：不删',
        {},
        () => files().write('b', '她建的'),
        () => disk.put('b', '主人存的'),
        { b: '主人存的' },
        ['b'],
      ],
      [
        '移走的文件存了一次：不移回，原处按备份写回',
        { b: 'b0' },
        () => files().move('b', 'c'),
        () => disk.put('c', '主人存的'),
        { b: 'b0', c: '主人存的' },
        ['c'],
      ],
      [
        '移走的文件挪开了，那里另放了一个：不移回，原处按备份写回',
        { b: 'b0' },
        () => files().move('b', 'c'),
        () => {
          renameSync(disk.at('c'), disk.at('d'));
          disk.put('c', '主人放的');
        },
        { b: 'b0', c: '主人放的', d: 'b0' },
        ['c'],
      ],
      [
        '删掉的文件，原处放了一个：不盖掉',
        { b: 'b0' },
        () => files().delete('b'),
        () => disk.put('b', '主人放的'),
        { b: '主人放的' },
        ['b'],
      ],
      [
        '移走的文件，原处放了一个：不盖掉',
        { b: 'b0' },
        () => files().move('b', 'c'),
        () => disk.put('b', '主人放的'),
        { b: '主人放的', c: 'b0' },
        ['b'],
      ],
      [
        '命令放的、她改过的文件存了一次：不换回命令写的',
        {},
        async () => {
          await files().mkdir('k');
          disk.put('k/b', '命令写的');
          await files().write('k/b', '她改的');
        },
        () => disk.put('k/b', '主人存的'),
        { 'k/': null, 'k/b': '主人存的' },
        ['k/b'],
      ],
      [
        '互换过名字的两个文件，其中一个存了一次：不挪它，另一个的原处还占着',
        { b: 'b0', c: 'c0' },
        async () => {
          await files().move('b', 't');
          await files().move('c', 'b');
          await files().move('t', 'c');
        },
        () => disk.put('c', '主人存的'),
        { b: 'c0', c: '主人存的' },
        ['c'],
        ['b'],
      ],
    ])('%s', async (_what, before, change, touch, after, conflicts, errors = []) => {
      disk.put('a', 'a0');
      for (const [path, content] of Object.entries(before)) disk.put(path, content!);
      await disk.turn(async () => {
        await files().write('n', '她建的');
        await files().write('a', 'a1');
        await change();
      });
      if (when === '之前') touch();
      expect(await (when === '之前' ? disk.rollback() : rollbackWhile(touch))).toEqual({
        tree: { a: 'a0', ...after },
        errors,
        conflicts,
      });
    });
  });

  it('主人在回滚做到一半时把移走的目录挪开了，在那里另建了一个：不移回', async () => {
    disk.put('a', 'a0');
    disk.put('b/f', 'f0');
    await disk.turn(async () => {
      await files().write('a', 'a1');
      await files().move('b', 'c');
    });
    const result = await rollbackWhile(() => {
      renameSync(disk.at('c'), disk.at('d'));
      disk.put('c/g', '主人放的');
    });
    expect(result).toEqual({
      tree: { a: 'a0', 'c/': null, 'c/g': '主人放的', 'd/': null, 'd/f': 'f0' },
      errors: [],
      conflicts: ['c'],
    });
  });

  it('移走的文件，原处现在是另一样：那一样回去时主人往移走的文件里存了一次，不挪它，原处按备份写回', async () => {
    disk.put('b', 'b0');
    disk.put('e', 'e0');
    await disk.turn(async () => {
      await files().move('b', 'c');
      await files().move('e', 'b');
    });
    expect(await rollbackWhile(() => disk.put('c', '主人存的'), 'b')).toEqual({
      tree: { b: 'b0', c: '主人存的', e: 'e0' },
      errors: [],
      conflicts: ['c'],
    });
  });

  it('文件与目录互换过名字，装着文件的那个目录回去时主人往文件里存了一次：不挪它给目录让路', async () => {
    disk.put('b', 'b0');
    disk.put('p/d/f', 'f0');
    await disk.turn(async () => {
      await files().move('b', 't');
      await files().move('p/d', 'b');
      await files().move('t', 'p/d');
      await files().move('p', 'q');
    });
    expect(await rollbackWhile(() => disk.put('q/d', '主人存的'), 'q')).toEqual({
      tree: { 'b/': null, 'b/f': 'f0', 'p/': null, 'p/d': '主人存的' },
      errors: ['p/d', 'b'],
      conflicts: ['p/d'],
    });
  });

  it('主人先改过的文件，回滚做到一半时又只换了名字的大小写：不盖掉', async ctx => {
    disk.put('a', 'a0');
    disk.put('b', 'b0');
    if (!existsSync(disk.at('B'))) return ctx.skip(); // 分大小写的卷上是两个文件
    await disk.turn(async () => {
      await files().write('a', 'a1');
      await files().write('b', 'b1');
    });
    disk.put('b', '主人存的');
    expect(await rollbackWhile(() => renameSync(disk.at('b'), disk.at('B')))).toEqual({
      tree: { B: '主人存的', a: 'a0' },
      errors: [],
      conflicts: ['b'],
    });
  });

  it.each([
    [
      '移回来的文件，主人在整次回滚做完之前删掉了：撤销时列进改过的，它回滚之前在的地方按备份写回',
      () => files().move('b', 'c'),
      { c: 'b0' },
    ],
    ['写回来的文件，主人在整次回滚做完之前删掉了：撤销时不写出来，列进改过的', () => files().delete('b'), {}],
    ['改回去的文件，主人在整次回滚做完之前删掉了：撤销时不写出来，列进改过的', () => files().write('b', 'b1'), {}],
  ])('%s', async (_what, change, after) => {
    for (const name of ['a', 'b']) disk.put(name, `${name}0`);
    await disk.turn(async () => {
      await change();
      await files().write('a', 'a1');
    });
    expect(await rollbackWhile(() => rmSync(disk.at('b')), 'a')).toEqual({
      tree: { a: 'a0' },
      errors: [],
      conflicts: [],
    });
    expect(await disk.undo()).toEqual({ tree: { a: 'a1', ...after }, errors: [], conflicts: ['b'] });
  });

  it.each<[string, string, Tree, () => Promise<unknown>, Tree]>([
    [
      '放过移走的文件的新目录删掉了',
      'rmdir',
      { f: 'f0' },
      async () => {
        await files().mkdir('n');
        await files().move('f', 'n/f');
      },
      { f: 'f0' },
    ],
    [
      '目录移回去了，里面的还没写回',
      'rename',
      { 'm/f': 'f0' },
      async () => {
        await files().move('m', 'n');
        await files().write('n/f', 'f1');
      },
      { 'm/': null, 'm/f': 'f0' },
    ],
  ])('%s，主人在整次回滚做完之前另建了一个只差大小写的，里面放了同名的文件：撤销时不动它', async (_what, when, before, change, after) => {
    for (const [path, content] of Object.entries(before)) disk.put(path, content!);
    const same = existsSync(disk.at(Object.keys(before)[0].toUpperCase()));
    await disk.turn(change);
    onDone(op => {
      if (op === when) disk.put('N/F', '主人放的');
    });
    const mine = { 'N/': null, 'N/F': '主人放的' };
    expect(await disk.rollback()).toEqual({ tree: { ...mine, ...after }, errors: [], conflicts: [] });
    vi.restoreAllMocks();
    const undone = await disk.undo();
    expect(undone.tree).toMatchObject(mine);
    // 分大小写的盘上是不相干的另一个目录，照样撤得成
    if (same) expect(undone).toMatchObject({ tree: { ...mine, ...after }, errors: [] });
    if (same) expect(undone.conflicts.sort()).toEqual(['n', 'n/f']);
  });

  it.each<[string, string, Tree]>([
    ['删掉了新建的文件，主人马上在那里放了一个', 'delete', { 'n/': null, 'n/f': '主人放的' }],
    ['删掉了新建的目录，主人马上在那里放了一个文件', 'rmdir', { n: '主人放的' }],
  ])('%s：撤销时不动它', async (_what, when, after) => {
    await disk.turn(() => files().write('n/f', '她建的'));
    const spy = onDone(op => {
      if (op !== when) return;
      spy.mockRestore();
      disk.put(Object.keys(after).at(-1)!, '主人放的');
    });
    expect(await disk.rollback()).toEqual({ tree: after, errors: [], conflicts: [] });
    expect((await disk.undo()).tree).toEqual(after);
  });

  it.skipIf(process.getuid?.() === 0)(
    '刚移回的目录一时看不了，主人这时换上了自己的：撤销时不动它，列进改过的',
    async () => {
      disk.put('d/e/f', 'f0');
      disk.put('z', 'z0');
      await disk.turn(async () => {
        await files().move('d/e', 'e');
        await files().write('z', 'z1');
      });
      const steps = [
        () => chmodSync(disk.at('d'), 0),
        () => {
          chmodSync(disk.at('d'), 0o755);
          rmSync(disk.at('d/e'), { recursive: true });
          disk.put('d/e/g', '主人放的');
        },
      ];
      onDone(() => steps.shift()!());
      const mine = { 'd/': null, 'd/e/': null, 'd/e/g': '主人放的' };
      expect(await disk.rollback()).toEqual({ tree: { ...mine, z: 'z0' }, errors: [], conflicts: [] });
      expect(await disk.undo()).toEqual({ tree: { ...mine, z: 'z1' }, errors: [], conflicts: ['d/e'] });
    },
  );

  it.skipIf(process.getuid?.() === 0)(
    '回滚时让过路、又放回原来停的地方的目录，主人在里面移走了的那一层放了文件：撤销时不动它',
    async () => {
      for (const [path, content] of Object.entries({ 'k/a/f': 'f0', 'h/g': 'g0', 'q/x': 'x0' }))
        disk.put(path, content);
      await disk.turn(async () => {
        await files().move('k/a', 't');
        await files().move('h', 'k/a');
        await files().move('t', 'h');
        await files().move('q', 'h/q');
        await files().write('h/q/x', 'x1');
        await files().mkdir('n');
      });
      // k 写不了：两个目录都换不回去
      chmodSync(disk.at('k'), 0o555);
      const { tree, ...rest } = await rollbackWhile(() => disk.put('h/q/x', '主人放的'), 'n');
      chmodSync(disk.at('k'), 0o755);
      const mine = { 'h/': null, 'h/f': 'f0', 'h/q/': null, 'h/q/x': '主人放的' };
      expect(tree).toEqual({ ...mine, 'k/': null, 'k/a/': null, 'k/a/g': 'g0', 'q/': null, 'q/x': 'x0' });
      expect(rest).toEqual({ errors: ['h', 'k/a'], conflicts: [] });
      const undone = await disk.undo();
      expect(undone.tree).toMatchObject(mine);
      expect(undone.conflicts).toEqual(['h/q', 'h/q/x']);
    },
  );

  it('存的内容超过备份的上限：撤销之后还在', async () => {
    disk.put('a', 'a0');
    disk.put('b', 'b0');
    await disk.turn(async () => {
      await files().write('a', 'a1');
      await files().write('b', 'b1');
    });
    const big = '主人刚存的'.repeat(400);
    await rollbackWhile(() => disk.put('b', big));
    expect((await disk.undo()).tree.b).toBe(big);
  });

  it('移走又改过的文件挪回原处之后、写回备份之前主人存了一次：不盖掉', async () => {
    disk.put('b', 'b0');
    await disk.turn(async () => {
      await files().write('b', 'b1');
      await files().move('b', 'c');
    });
    onDone(op => {
      if (op === 'rename') disk.put('b', '主人存的');
    });
    expect(await disk.rollback()).toEqual({ tree: { b: '主人存的' }, errors: [], conflicts: ['b'] });
  });

  it.each<[string, Tree, () => Promise<unknown>, () => void, Tree, string[], string[]?]>([
    [
      '写回的文件存了一次',
      { b: 'b0' },
      () => files().write('b', 'b1'),
      () => disk.put('b', '主人存的'),
      { b: '主人存的' },
      ['b'],
    ],
    [
      '写回的文件换成了另一个',
      { b: 'b0' },
      () => files().write('b', 'b1'),
      () => {
        disk.put('b.new', '主人存的');
        renameSync(disk.at('b.new'), disk.at('b'));
      },
      { b: '主人存的' },
      ['b'],
    ],
    ['写回的文件删掉了', { b: 'b0' }, () => files().write('b', 'b1'), () => rmSync(disk.at('b')), {}, ['b']],
    [
      '放回来的文件存了一次',
      { b: 'b0' },
      () => files().delete('b'),
      () => disk.put('b', '主人存的'),
      { b: '主人存的' },
      ['b'],
    ],
    [
      '删掉的文件，那里放了一个',
      {},
      () => files().write('b', '她建的'),
      () => disk.put('b', '主人放的'),
      { b: '主人放的' },
      ['b'],
    ],
    [
      '删掉的目录，那里放了一个文件',
      {},
      () => files().write('n/b', '她建的'),
      () => disk.put('n/b', '主人放的'),
      { 'n/': null, 'n/b': '主人放的' },
      ['n/b'],
    ],
    [
      '移回去的文件，移到过的那里放了一个',
      { b: 'b0' },
      () => files().move('b', 'c'),
      () => disk.put('c', '主人放的'),
      { b: 'b0', c: '主人放的' },
      ['c'],
    ],
    [
      '移回去的目录，移到过的那里放了一个',
      { 'b/f': 'f0' },
      async () => {
        await files().write('b/f', 'f1');
        await files().move('b', 'c');
      },
      () => disk.put('c/f', '主人放的'),
      { 'b/': null, 'b/f': 'f0', 'c/': null, 'c/f': '主人放的' },
      ['c', 'c/f'],
    ],
    [
      '移回去的目录里，删掉的文件那里放了一个',
      { 'b/f': 'f0' },
      async () => {
        await files().move('b', 'c');
        await files().write('c/new', '她建的');
      },
      () => disk.put('b/new', '主人放的'),
      { 'b/': null, 'b/f': 'f0', 'b/new': '主人放的', 'c/': null, 'c/new': '她建的' },
      ['b/new'],
      ['c'],
    ],
    [
      '那里先删掉过她建的、原来的随后移回去，主人又删掉了',
      { b: 'b0' },
      async () => {
        await files().move('b', 'c');
        await files().write('b', '她建的');
      },
      () => rmSync(disk.at('b')),
      { c: 'b0' },
      ['b'],
    ],
    // 名字折叠后相同、盘上是两样的（kapı 与 kapi），只有动了的那一样不动
    [
      '写回的文件存了一次，之后写回的另一个只差写法',
      { kapı: 'a0', kapi: 'b0' },
      async () => {
        await files().write('kapı', 'a1');
        await files().write('kapi', 'b1');
      },
      () => disk.put('kapı', '主人存的'),
      { kapı: '主人存的', kapi: 'b1' },
      ['kapı'],
    ],
    [
      '写回的文件存了一次，之后移走的另一个目录只差写法',
      { 'kapı/x': 'x0', 'e/y': 'y0' },
      async () => {
        await files().write('kapı/x', 'x1');
        await files().move('e', 'kapi');
      },
      () => disk.put('kapı/x', '主人存的'),
      { 'kapı/': null, 'kapı/x': '主人存的', 'kapi/': null, 'kapi/y': 'y0' },
      ['kapı/x'],
    ],
    [
      '删掉的文件那里放了一个，之后移回来的另一个目录只差写法',
      { 'kapı/k': 'k0', 'kapi/y': 'y0' },
      async () => {
        await files().write('kapı/x', '她建的');
        await files().move('kapi', 'e');
      },
      () => disk.put('kapı/x', '主人放的'),
      { 'kapı/': null, 'kapı/k': 'k0', 'kapı/x': '主人放的', 'e/': null, 'e/y': 'y0' },
      ['kapı/x'],
    ],
    [
      '移回去的目录，移到过的那里放了一个，之后移回来的另一个只差写法',
      { 'e/x': 'x0', 'kapi/k': 'k0' },
      async () => {
        await files().move('e', 'kapı');
        await files().write('kapı/x', 'x1');
        await files().move('kapi', 'g');
      },
      () => disk.put('kapı/x', '主人放的'),
      { 'e/': null, 'e/x': 'x0', 'kapı/': null, 'kapı/x': '主人放的', 'g/': null, 'g/k': 'k0' },
      ['kapı', 'kapı/x'],
    ],
    [
      '移回去的目录，移到过的那里放了一个，之后移走的另一个只差写法',
      { 'e/x': 'x0', 'g/k': 'k0' },
      async () => {
        await files().move('e', 'kapı');
        await files().write('kapı/x', 'x1');
        await files().move('g', 'kapi');
      },
      () => disk.put('kapı/x', '主人放的'),
      { 'e/': null, 'e/x': 'x0', 'kapı/': null, 'kapı/x': '主人放的', 'kapi/': null, 'kapi/k': 'k0' },
      ['kapı', 'kapı/x'],
    ],
  ])('主人在回滚途中动了已经回滚好的：%s，撤销时不动它，列进改过的', async (_what, before, change, touch, after, conflicts, errors = []) => {
    disk.put('z', 'z0');
    for (const [path, content] of Object.entries(before)) disk.put(path, content!);
    await disk.turn(async () => {
      await change();
      await files().write('z', 'z1');
    });
    expect(await rollbackWhile(touch, 'z')).toMatchObject({ errors: [], conflicts: [] });
    expect(await disk.undo()).toEqual({ tree: { ...after, z: 'z1' }, errors, conflicts });
  });

  /** 一轮里做 change，检查点记下它之后回合就结束，还没轮到做；放行之后才做 */
  async function endedHalfway(change: () => Promise<unknown>, first?: () => void) {
    const [recorded, go] = [deferred(), deferred()];
    onRecorded(() => {
      first?.();
      recorded.resolve();
      return go.promise;
    });
    let done: Promise<unknown> | undefined;
    const turn = disk.turn(async () => {
      done = change().catch(err => err);
      await recorded.promise;
    });
    await new Promise(resolve => setTimeout(resolve, 50));
    go.resolve();
    await Promise.all([turn, done]);
    vi.restoreAllMocks();
  }

  it.each<[string, () => Promise<unknown>, Tree]>([
    ['写', () => files().write('d/f', '改过'), { 'd/': null, 'd/f': '改过', 'd/g': 'g0' }],
    ['移动', () => files().move('d', 'e'), { 'e/': null, 'e/f': 'f0', 'e/g': 'g0' }],
    ['删除', () => files().delete('d/f'), { 'd/': null, 'd/g': 'g0' }],
    ['建目录', () => files().mkdir('n'), { 'd/': null, 'd/f': 'f0', 'd/g': 'g0', 'n/': null }],
  ])('一轮结束时一次%s还没做完：等它做完再收尾，回滚撤得掉', async (_what, change, after) => {
    disk.put('d/f', 'f0');
    disk.put('d/g', 'g0');
    const before = disk.tree();
    await endedHalfway(change);
    expect(disk.tree()).toEqual(after);
    expect(await disk.rollback()).toEqual({ tree: before, errors: [], conflicts: [] });
  });

  it('一轮结束时一次排他新建还没占住，别人先写成了那个文件：不记成她建的，回滚不删', async () => {
    const view = disk.storage.local(disk.credential);
    await endedHalfway(
      () => view.writeFile(disk.at('f'), '她的', { exclusive: true }),
      () => disk.put('f', '别人写成的'),
    );
    expect(await disk.recorded()).toBe(false);
    expect(disk.tree()).toEqual({ f: '别人写成的' });
  });
});

describe('分大小写的盘', () => {
  it.each([
    ['', async () => {}],
    [
      '，她还建过一个只差大小写的',
      (s: ReturnType<typeof makeCheckpointService>) => s.files.writeFile('/w/A', '她建的'),
    ],
  ])('写回的文件，主人在整次回滚做完之前删掉了%s：撤销时不写回，列进改过的', async (_which, also) => {
    const s = makeCheckpointService();
    for (const name of ['a', 'z']) s.disk.set(`/w/${name}`, '原样');
    await s.svc.runTurn('t1', 's', async () => {
      await s.files.writeFile('/w/a', '改过');
      await also(s);
      await s.files.writeFile('/w/z', '改过');
    });
    const spy = onRecorded(path => path === '/w/z' && s.disk.delete('/w/a'));
    const { errors, conflicts } = await s.svc.rollback('s', 't1', 'code', CREDENTIAL);
    spy.mockRestore();
    expect([errors, conflicts, s.disk.get('/w/z')]).toEqual([[], [], '原样']);
    const undone = await s.svc.undoRollback('s', 't1', CREDENTIAL);
    expect([undone.conflicts, s.disk.get('/w/a'), s.disk.get('/w/z')]).toEqual([['/w/a'], undefined, '改过']);
  });
});

describe('清检查点', () => {
  /** 会话 s1、s2 各跑完一轮，改过 /w/<会话> */
  async function twoSessions() {
    const s = makeCheckpointService();
    for (const id of ['s1', 's2']) {
      s.disk.set(`/w/${id}`, '原样');
      await s.svc.runTurn('t1', id, async () => void (await s.files.writeFile(`/w/${id}`, '改过')));
    }
    /** 会话 s1 的回滚停在写回上，直到放行 */
    const rollbackHeld = async () => {
      const [writing, go] = [deferred(), deferred()];
      const { writeFile } = s.files;
      s.files.writeFile = async (path, data) => {
        s.files.writeFile = writeFile;
        writing.resolve();
        await go.promise;
        return writeFile(path, data);
      };
      const done = s.svc.rollback('s1', 't1', 'code', CREDENTIAL);
      await writing.promise;
      return { go: go.resolve, done };
    };
    /** 会话 id 里开一轮，写过 /w/<会话> 之后停住，直到放行；之后再写 /w/late */
    const turnHeld = async (id: string) => {
      const [wrote, go] = [deferred(), deferred()];
      const done = s.svc.runTurn('t2', id, async () => {
        await s.files.writeFile(`/w/${id}`, '第二轮改的');
        wrote.resolve();
        await go.promise;
        await s.files.writeFile('/w/late', '后来写的');
      });
      await wrote.promise;
      return { go: go.resolve, done };
    };
    const kept = (id: string) =>
      new Set(
        [...s.disk.keys()].flatMap(key =>
          /^ws:\/checkpoints\/([^/]+)\/([^/]+)/.exec(key)?.[1] === id ? key.split('/')[3] : [],
        ),
      );
    return { ...s, rollbackHeld, turnHeld, kept };
  }

  it('清一个会话时它有一轮在跑：别的回合清掉，这一轮的备份留着，之后回滚得回去', async () => {
    const { svc, disk, turnHeld, kept } = await twoSessions();
    const turn = await turnHeld('s1');
    expect(await svc.clearSession('s1')).toBe(1);
    expect(kept('s1')).toEqual(new Set(['t2']));
    turn.go();
    await turn.done;
    const result = await svc.rollback('s1', 't2', 'code', CREDENTIAL);
    expect([result.errors, disk.get('/w/s1'), disk.get('/w/late')]).toEqual([[], '改过', undefined]);
  });

  it('清空全部时一个会话的回滚还在做：别的会话的照样先清掉，它们这时开了新的一轮的，那一轮的备份留着', async () => {
    const { svc, disk, rollbackHeld, turnHeld, kept } = await twoSessions();
    const back = await rollbackHeld();
    const cleared = svc.clearAll();
    await vi.waitFor(() => expect(kept('s2')).toEqual(new Set()));
    const turn = await turnHeld('s2');
    back.go();
    await back.done;
    expect(await cleared).toBe(2);
    expect([kept('s1'), kept('s2')]).toEqual([new Set(), new Set(['t2'])]);
    turn.go();
    await turn.done;
    const result = await svc.rollback('s2', 't2', 'code', CREDENTIAL);
    expect([result.errors, disk.get('/w/s2')]).toEqual([[], '改过']);
  });

  it('清空全部时有会话的一轮在跑：它的备份留着', async () => {
    const { svc, turnHeld, kept } = await twoSessions();
    const turn = await turnHeld('s2');
    await svc.clearAll();
    expect([kept('s1'), kept('s2')]).toEqual([new Set(), new Set(['t2'])]);
    turn.go();
    await turn.done;
  });

  it('停用时正在删检查点：删完才停', async () => {
    const { svc, storage, kept } = await twoSessions();
    const [deleting, go] = [deferred(), deferred()];
    const { delete: remove } = storage;
    storage.delete = async uri => {
      deleting.resolve();
      await go.promise;
      return remove(uri);
    };
    const cleared = svc.clearSession('s1');
    await deleting.promise;
    let stopped = false;
    const stopping = svc.flushAll().then(() => {
      stopped = true;
    });
    await new Promise(resolve => setImmediate(resolve));
    expect([stopped, kept('s1').size]).toEqual([false, 1]);
    go.resolve();
    await stopping;
    expect(kept('s1').size).toBe(0);
    await cleared;
  });
});

describe('整个插件', () => {
  const cleanups: Array<() => unknown> = [];
  afterEach(async () => {
    for (const each of cleanups.splice(0).reverse()) await each();
  });

  /** 真磁盘上装好检查点插件；turn 跑会话 s 的一轮，写一条消息、改一个文件 */
  async function boot() {
    const base = realpathSync(mkdtempSync(join(tmpdir(), 'aalis-cp-timing-')));
    const work = join(base, 'work');
    mkdirSync(work);
    const app = new App({ logger: silentLogger() });
    const stop = () => app.stop();
    cleanups.push(() => rmSync(base, { recursive: true, force: true }), stop);
    await registerHubs(app);
    provideHostPaths(app, base);
    await app.plugins.register(storageLocalPlugin, {});
    await app.plugins.register(checkpointPlugin, { coverage: 'all' });
    await app.plugins.register(memoryInMemoryPlugin);
    await app.plugins.register(sessionSettingsPlugin, {});
    await pluginsSettled(app);
    const host = app.bind({ checkpoint, hooks, memory, services, storage });
    const store = host.services.use.get(memory) as MemoryService;
    const view = host.storage.use.local(fullCredential());
    const turn = async (sessionId: string, turnId: string, said: string, body: () => Promise<unknown>) => {
      const inputs = [{ message: { platform: 'webui', content: said, sessionId } }];
      await host.hooks.use.run('agent:turn:before', { turnId, sessionId, inputs } as never, async () => {
        const metadata = { turnId };
        await host.memory.use.saveMessage(sessionId, { role: 'user', content: said, timestamp: Date.now(), metadata });
        await body();
      });
    };
    /** 清掉 types 这几类，做法同 /clear -t；不给会话是全部 */
    const clear = (types: string[], sessionId: string | undefined, run: () => Promise<unknown>) =>
      host.hooks.use.run(
        'memory:clear',
        { scope: sessionId ? 'session' : 'all', types, sessionId, results: [] } as never,
        async () => void (await run()),
      );
    /** 只清消息历史 */
    const clearHistory = (sessionId?: string) =>
      clear(['context'], sessionId, async () => {
        for (const id of sessionId ? [sessionId] : ['s', 'other']) await host.memory.use.clearSession(id);
      });
    /** 会话 id 里说 said 的那一轮改了 a，回滚到它之前，交回恢复记录的 id */
    const rewound = async (id: string, said: string) => {
      const path = join(work, id);
      writeFileSync(path, '原样');
      await turn(id, 't1', said, () => view.writeFile(path, '改过'));
      const service = host.checkpoint.use;
      const { revision } = await service.previewRange(id, 't1', 'code-and-chat');
      const { rangeId, errors } = await service.rollbackRange(id, 't1', 'code-and-chat', revision, fullCredential());
      expect([errors, await host.memory.use.getFullHistory(id, Infinity)]).toEqual([[], []]);
      return rangeId!;
    };
    /** 数据目录里有 text 的文件 */
    const having = (text: string, dir = base): string[] =>
      readdirSync(dir, { withFileTypes: true }).flatMap(item => {
        const at = join(dir, item.name);
        if (item.isDirectory()) return at === work ? [] : having(text, at);
        return readFileSync(at, 'utf-8').includes(text) ? [at] : [];
      });
    /** 之后放回消息时停在存之前：到了那里、放行 */
    const holdSaving = () => {
      const held = [deferred(), deferred()] as const;
      const saveMessage = store.saveMessage.bind(store);
      vi.spyOn(store, 'saveMessage').mockImplementation(async (...args) => {
        held[0].resolve();
        await held[1].promise;
        return saveMessage(...args);
      });
      return held;
    };
    return { base, work, stop, host, view, turn, clear, clearHistory, rewound, having, holdSaving };
  }

  it.each<[string, string | undefined, number]>([
    ['一个会话的', 's', 1],
    ['全部会话的', undefined, 0],
  ])('回滚到会话末尾之后只清%s消息历史：删掉的那段对话不留在恢复记录里，也放不回来', async (_which, target, others) => {
    const { host, clearHistory, rewound, having } = await boot();
    const rangeId = await rewound('s', '一句<秘密>');
    await rewound('other', '另一句<别的>');
    expect([having('<秘密>').length, having('<别的>').length]).toEqual([1, 1]);
    await clearHistory(target);
    expect([having('<秘密>').length, having('<别的>').length]).toEqual([0, others]);
    const { ok } = await host.checkpoint.use.undoRange('s', rangeId, fullCredential());
    expect([ok, await host.memory.use.getFullHistory('s', Infinity)]).toEqual([false, []]);
  });

  it('只清消息历史时，正要清又回滚到会话末尾：那一次的恢复记录也不留', async () => {
    const { host, clear, rewound, having } = await boot();
    await clear(['context'], 's', async () => {
      await rewound('s', '一句<秘密>');
      expect(having('<秘密>')).toHaveLength(1);
      await host.memory.use.clearSession('s');
    });
    expect(having('<秘密>')).toEqual([]);
  });

  it.each([
    ['消息历史', 'context'],
    ['别的种类', 'vectors'],
  ])('只清%s：一轮一轮的检查点照旧留着，回滚得回去', async (_which, type) => {
    const { work, host, view, turn, clear } = await boot();
    const path = join(work, 'a');
    writeFileSync(path, '原样');
    await turn('s', 't1', '改', () => view.writeFile(path, '改过'));
    await clear([type], 's', async () => {});
    const { errors } = await host.checkpoint.use.rollback('s', 't1', 'code', fullCredential());
    expect([errors, readFileSync(path, 'utf-8')]).toEqual([[], '原样']);
  });

  it('只清别的种类：回滚到会话末尾的恢复记录留着，撤得回', async () => {
    const { host, clear, rewound } = await boot();
    const rangeId = await rewound('s', '一句话');
    await clear(['vectors'], 's', async () => {});
    const { ok } = await host.checkpoint.use.undoRange('s', rangeId, fullCredential());
    expect([ok, await host.memory.use.getFullHistory('s', Infinity)]).toMatchObject([true, [{ content: '一句话' }]]);
  });

  it('清一个会话时别的会话在跑：这个会话的目录整个删掉', async () => {
    const { base, work, view, turn, clear } = await boot();
    const sessions = () =>
      readdirSync(base, { recursive: true, withFileTypes: true })
        .filter(item => item.isDirectory() && /^s[12]$/.test(item.name))
        .map(item => item.name);
    for (const id of ['s1', 's2']) await turn(id, 't1', '改', () => view.writeFile(join(work, 'a'), id));
    expect(sessions().sort()).toEqual(['s1', 's2']);
    await turn('s1', 't2', '再改', () => clear(['checkpoint'], 's2', async () => {}));
    expect(sessions()).toEqual(['s1']);
  });

  it('撤销回滚到会话末尾做到一半时只清消息历史：等撤销做完再清，清掉的不又放回来', async () => {
    const { host, clearHistory, rewound, holdSaving } = await boot();
    const rangeId = await rewound('s', '一句话');
    const [inside, go] = holdSaving();
    const undoing = host.checkpoint.use.undoRange('s', rangeId, fullCredential());
    await inside.promise;
    const cleared = clearHistory('s');
    go.resolve();
    await Promise.all([undoing, cleared]);
    expect(await host.memory.use.getFullHistory('s', Infinity)).toEqual([]);
  });

  it('清全部消息历史，一个会话的恢复记录删不掉、另一个会话的撤销还在做：照样等撤销做完再清', async () => {
    const { host, clearHistory, rewound, having, holdSaving } = await boot();
    const rangeId = await rewound('s', '一句<秘密>');
    await rewound('other', '另一句');
    const locked = dirname(having('另一句')[0]);
    chmodSync(locked, 0o500);
    cleanups.push(() => chmodSync(locked, 0o700));
    const [inside, go] = holdSaving();
    const undoing = host.checkpoint.use.undoRange('s', rangeId, fullCredential());
    await inside.promise;
    const cleared = clearHistory();
    // 删不掉的那一个早就报完
    await new Promise(resolve => setTimeout(resolve, 100));
    go.resolve();
    await Promise.all([undoing, cleared]);
    expect([await host.memory.use.getFullHistory('s', Infinity), having('<秘密>')]).toEqual([[], []]);
  });

  it.each([
    '一轮的',
    '到会话末尾的',
  ])('停用时一次%s回滚还在做：文件做完、撤销记录存下才停，对话不动、写明', async which => {
    const { work, stop, host, view, turn, having } = await boot();
    const paths = Array.from({ length: 40 }, (_, i) => join(work, `f${i}`));
    for (const path of paths) writeFileSync(path, '原样');
    await turn('s', 't1', '改', async () => {
      for (const path of paths) await view.writeFile(path, '改过');
    });
    const service = host.checkpoint.use;
    const started = deferred();
    onRecorded(() => started.resolve());
    const scope = 'code-and-chat';
    const { revision } = await service.previewRange('s', 't1', scope);
    const back =
      which === '一轮的'
        ? service.rollback('s', 't1', scope, fullCredential())
        : service.rollbackRange('s', 't1', scope, revision, fullCredential());
    await started.promise;
    await stop();
    expect(paths.filter(path => readFileSync(path, 'utf-8') !== '原样')).toEqual([]);
    const { errors, ...rest } = await back;
    expect(rest).toMatchObject({ conflicts: [], deletedMessages: 0 });
    expect(toSource(errors)).toEqual([{ path: '', reason: '检查点正在关闭，对话没有回滚' }]);
    expect(having('"undo"')).toHaveLength(1);
  });
});
