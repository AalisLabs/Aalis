import {
  chmodSync,
  existsSync,
  linkSync,
  readdirSync,
  readFileSync,
  renameSync,
  rmSync,
  statSync,
  symlinkSync,
  unlinkSync,
  utimesSync,
  writeFileSync,
} from 'node:fs';
import { join } from 'node:path';
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import { foldsCase } from '../../packages/api-reach/src/index.js';
import type { MutationReader } from '../../packages/api-storage/src/index.js';
import { Ledger } from '../../packages/plugin-checkpoint/src/ledger.js';
import { type Backup, distinct, lineage } from '../../packages/plugin-checkpoint/src/versions.js';
import { makeCheckpointService } from '../fixtures/checkpoint-disk.js';
import { realDiskCheckpoint } from '../fixtures/real-disk-checkpoint.js';

// ════════════════════════════════════════════════════════════
// 一个文件的旧版本与恢复（检查点服务这一层，真实磁盘，上限 1024 字节）：列出的是各轮改它之前留的备份与回滚换掉的内容，跟着经视图做的
// 改名、搬家走。恢复是在这一轮里经本机文件视图写一次，写之前现在的内容一定先存下，存不下就一个字节都不动。
// ════════════════════════════════════════════════════════════

let disk: Awaited<ReturnType<typeof realDiskCheckpoint>>;
beforeEach(async () => {
  disk = await realDiskCheckpoint();
});
afterEach(() => disk.close());

const BIG = '大'.repeat(500);
let turns = 0;
/** 跑一轮，交回回合 id */
async function turn(body: () => Promise<unknown>, session = 's'): Promise<string> {
  // Linux 上建立时间几毫秒一格，删了再建的又常是同一个编号：这一轮之前就有的，要早过一格
  if (process.platform === 'linux') await new Promise(resolve => setTimeout(resolve, 10));
  const id = `t${++turns}`;
  await disk.svc.runTurn(id, session, async () => void (await body()));
  return id;
}

const relative = (path: string) => path.slice(disk.at('').length).replace(/^\//, '');
const read = (path: string) => readFileSync(disk.at(path), 'utf-8');

async function versionsOf(path: string) {
  const { versions, movedTo } = lineage(await disk.svc.history(), disk.at(path));
  return { versions: distinct(versions), movedTo: movedTo && { ...movedTo, path: relative(movedTo.path) } };
}
/** 那个文件移到了哪、还在那里；别的情形没有 */
async function movedTo(path: string): Promise<string | undefined> {
  const { movedTo: to } = await versionsOf(path);
  return to && !to.gone ? to.path : undefined;
}
/** path 与附近记着备份的，path 与它里面的排在前面 */
const near = async (path: string) =>
  lineage(await disk.svc.history(), disk.at(path))
    .near()
    .flat()
    .map(relative);
/** 恢复 path 的那一份，交回回执说没说现在的内容改过 */
async function changed(path: string, to: Backup): Promise<boolean> {
  let done!: Awaited<ReturnType<typeof restore>>;
  await turn(async () => {
    done = await restore(path, to);
  });
  return done.changed;
}
/** 列出来的各份：有备份的写「当时的路径=内容」，没有的写「当时的路径：为什么」 */
async function list(path: string): Promise<string[]> {
  const { versions } = await versionsOf(path);
  return Promise.all(
    versions.map(async each =>
      'saved' in each
        ? `${relative(each.path)}=${await disk.svc.read(each)}`
        : `${relative(each.path)}：${each.none.replace(/\s*\(.*/, '')}`,
    ),
  );
}
/** 内容是 content 的那一份旧版本 */
async function version(path: string, content: string): Promise<Backup> {
  for (const each of (await versionsOf(path)).versions)
    if ('saved' in each && String(await disk.svc.read(each)) === content) return each;
  throw new Error(`${path} 没有内容是 ${content} 的旧版本`);
}
const restore = (path: string, to: Backup) => disk.svc.restore(disk.credential, disk.at(path), to);
const rollback = (id: string, session = 's') => disk.svc.rollback(session, id, 'code', disk.credential);

describe('列出旧版本', () => {
  it('改过两轮的列出两份，新的在前，时间首尾相接', async () => {
    disk.put('a.md', '一');
    await turn(() => disk.files.write('a.md', '二'));
    await turn(() => disk.files.write('a.md', '三'));
    expect(await list('a.md')).toEqual(['a.md=二', 'a.md=一']);
    const [second, first] = (await versionsOf('a.md')).versions as Backup[];
    expect(Math.abs(Date.parse(second.saved.mtime) - first.at)).toBeLessThan(1000);
    expect(second.saved).toMatchObject({ size: 3, mode: statSync(disk.at('a.md')).mode & 0o777 });
  });

  it('这一轮新建的与没有备份的写明，一轮里没有备份的写几遍只列一次', async () => {
    disk.put('big', BIG);
    await turn(async () => {
      await disk.files.write('new', '新');
      await disk.files.write('big', '小');
      await disk.files.write('big', '更小');
    });
    expect(await list('new')).toEqual(['new：新建的，之前没有这个文件']);
    expect(await list('big')).toEqual(['big：之前的内容没有备份：文件过大']);
  });

  it('没有备份的写明这个路径自己的原因；移走的、改过又删掉的、新建又删掉的不当成没有备份', async () => {
    for (const path of ['big', 'moved', 'only']) disk.put(path, BIG);
    disk.put('d/x', '一');
    disk.put('a', '一');
    await turn(async () => {
      await disk.files.delete('d');
      await disk.files.write('big', '小');
      await disk.files.move('big', 'big2');
      await disk.files.move('moved', 'moved2');
      await disk.files.write('moved2', '小');
      await disk.files.move('only', 'only2');
      await disk.files.write('a', '二');
      await disk.files.delete('a');
      await disk.files.write('new', '新');
      await disk.files.delete('new');
    });
    for (const path of ['big', 'moved2']) expect(await list(path)).toEqual([`${path}：之前的内容没有备份：文件过大`]);
    expect(await list('only2')).toEqual([]);
    expect(await list('a')).toEqual(['a=一']);
    expect(await list('new')).toEqual(['new：新建的，之前没有这个文件']);
    // 删掉的也写明；同一轮里原因不同的、不同的轮里的各列各的
    disk.put('gone', BIG);
    for (const content of ['新', '又新'])
      await turn(async () => {
        await disk.files.delete('gone');
        await disk.files.write('gone', content);
        unlinkSync(disk.at('gone'));
        disk.put('gone', BIG);
      });
    const rows = ['gone：新建的，之前没有这个文件', 'gone：之前的内容没有备份：文件过大'];
    expect(await list('gone')).toEqual([...rows, ...rows]);
    for (const content of ['新', '又新']) {
      await turn(() => disk.files.write('temp', content));
      unlinkSync(disk.at('temp'));
    }
    expect(await list('temp')).toEqual(Array(2).fill('temp：新建的，之前没有这个文件'));
  });

  it('移走时备份的与之后备份的，原地改过就是两份，没改过算一份', async () => {
    for (const [name, content] of [
      ['a', '二'],
      ['b', '更长的二'],
    ]) {
      disk.put(name, '一');
      const { mtime } = statSync(disk.at(name));
      await turn(() => disk.files.move(name, `${name}2`));
      // 编号不变的原地改写：一次大小一样、时间不同，一次时间改回原来的、大小不同
      writeFileSync(disk.at(`${name}2`), content);
      if (name === 'b') utimesSync(disk.at('b2'), mtime, mtime);
      else utimesSync(disk.at('a2'), mtime, new Date(mtime.getTime() + 5000));
      await turn(() => disk.files.write(`${name}2`, '三'));
      expect(await list(`${name}2`)).toEqual([`${name}2=${content}`, `${name}=一`]);
    }
  });

  it('网页回滚换掉的内容列得出，撤销回滚之后不再列', async () => {
    disk.put('a', '一');
    disk.put('b', '改名的');
    const id = await turn(() => disk.files.write('a', '二').then(() => disk.files.move('b', 'c')));
    expect((await rollback(id)).errors).toEqual([]);
    expect(await list('a')).toEqual(['a=二', 'a=一']);
    const undone = await version('a', '二');
    expect(undone.id).toBe(`${id}/undo/0.bin`);
    await disk.svc.undoRollback('s', id, disk.credential);
    expect(readdirSync(await disk.storage.resolveLocalPath(`data:/checkpoints/s/${id}`))).not.toContain('undo');
    expect(await list('a')).toEqual(['a=一']);
    await turn(() => expect(restore('a', undone)).rejects.toThrow('没有这一份旧版本'));
    expect(read('a')).toBe('二');
  });

  /** 一轮改了 names 各处再回滚，之后人又改了 a；交回撤销 */
  async function rolledThenEdited(...names: string[]) {
    for (const name of names) disk.put(name, '原来的');
    const id = await turn(async () => {
      for (const name of names) await disk.files.write(name, `她改的 ${name}`);
    });
    await rollback(id);
    disk.put('a', '手改的');
    return { id, undo: () => disk.svc.undoRollback('s', id, disk.credential) };
  }

  it('撤销时没撤成、之后又被改过的一处：回滚换掉的那一份照样列得出，写明现在的改过；撤成了的不再列', async () => {
    const { id, undo } = await rolledThenEdited('a', 'b');
    const kept = await version('a', '她改的 a');
    expect((await undo()).conflicts).toEqual([disk.at('a')]);
    expect(await list('a')).toEqual(['a=她改的 a', 'a=原来的']);
    expect(await list('b')).toEqual(['b=原来的']);
    expect(readdirSync(await disk.storage.resolveLocalPath(`data:/checkpoints/s/${id}/undo/blobs`))).toHaveLength(1);
    expect(await changed('a', kept)).toBe(true);
    expect(read('a')).toBe('她改的 a');
    expect((await disk.svc.turns('s')).find(({ turnId }) => turnId === id)).toMatchObject({ files: true, undo: false });
  });

  it('撤销时放回去的地方有了别的东西：写明，不留着等下一次，要放回去的那一份列得出', async () => {
    const id = await turn(() => disk.files.write('d/x', '她写的'));
    await rollback(id);
    disk.put('d', '手放的');
    expect(await disk.svc.undoRollback('s', id, disk.credential)).toMatchObject({
      errors: [{ path: disk.at('d/x') }],
      conflicts: [disk.at('d')],
    });
    expect((await disk.svc.turns('s'))[0].undo).toBe(false);
    expect(read('d')).toBe('手放的');
    unlinkSync(disk.at('d'));
    expect((await list('d/x'))[0]).toBe('d/x=她写的');
  });

  it('撤销时有一处之后又被改过、另一处写不了，好了再撤销一次：改过的那一处换掉的那一份还在', async () => {
    const { undo } = await rolledThenEdited('a', 'd/x');
    chmodSync(disk.at('d'), 0o555);
    expect(await undo()).toMatchObject({ conflicts: [disk.at('a')], errors: [{ path: disk.at('d/x') }] });
    chmodSync(disk.at('d'), 0o755);
    expect((await undo()).errors).toEqual([]);
    expect(await list('a')).toEqual(['a=她改的 a', 'a=原来的']);
    expect(await list('d/x')).toEqual(['d/x=原来的']);
  });

  it.each([
    [['a', 'b']],
    [['b', 'a']],
  ])('没撤成的那一份留着，再回滚、再撤销这一轮：它还是那一份，新换掉的另存（依次改 %j）', async names => {
    const { id, undo } = await rolledThenEdited(...names);
    await undo();
    expect((await rollback(id)).conflicts).toEqual([disk.at('a')]);
    expect(await list('a')).toEqual(['a=她改的 a', 'a=原来的']);
    expect(await list('b')).toEqual(['b=她改的 b', 'b=原来的']);
    expect(await undo()).toMatchObject({ conflicts: [], errors: [] });
    expect(read('b')).toBe('她改的 b');
    expect(await list('a')).toEqual(['a=她改的 a', 'a=原来的']);
    expect(await list('b')).toEqual(['b=原来的']);
  });

  it('撤销时重新删掉的，回滚时建回来那一次不再列', async () => {
    disk.put('a', '原来的');
    disk.put('删掉的', '原来的');
    const id = await turn(() => disk.files.write('a', '她改的').then(() => disk.files.delete('删掉的')));
    await rollback(id);
    disk.put('a', '手改的');
    expect((await disk.svc.undoRollback('s', id, disk.credential)).conflicts).toEqual([disk.at('a')]);
    expect(await list('删掉的')).toEqual(['删掉的=原来的']);
  });

  describe('撤销时有的改名改回去了、有的没有：写现在的名字，改名前后的都列得出', () => {
    /** 一轮改了 d/x、给 d 改了名、改了 g/y，再回滚；做 act 之后撤销一次，交回报错的各处 */
    async function halfUndone(act: () => void) {
      disk.put('d/x', '原来的');
      disk.put('g/y', '原来的');
      const id = await turn(async () => {
        await disk.files.write('d/x', '她改的');
        await disk.files.move('d', 'e');
        await disk.files.write('g/y', '她改的');
      });
      await rollback(id);
      act();
      const { errors } = await disk.svc.undoRollback('s', id, disk.credential);
      return errors.map(({ path }) => relative(path));
    }

    it('改回去了，另一处写不了', async () => {
      expect(await halfUndone(() => chmodSync(disk.at('g'), 0o555))).toEqual(['g/y']);
      chmodSync(disk.at('g'), 0o755);
      expect(read('e/x')).toBe('她改的');
      expect([await list('e/x'), await movedTo('d/x')]).toEqual([['d/x=原来的'], 'e/x']);
    });

    it('要改回去的名字上有了别的东西，没改回去', async () => {
      expect(await halfUndone(() => disk.put('e', '手放的'))).toEqual(['e/x']);
      expect(read('d/x')).toBe('原来的');
      expect(await list('d/x')).toEqual(['d/x=她改的', 'd/x=原来的']);
    });
  });

  it('撤销没做成、留着再撤一次的，回滚换掉的内容照样列得出', async () => {
    disk.put('d/a', '一');
    const id = await turn(() => disk.files.write('d/a', '二'));
    expect((await rollback(id)).errors).toEqual([]);
    chmodSync(disk.at('d'), 0o500);
    expect((await disk.svc.undoRollback('s', id, disk.credential)).errors).toHaveLength(1);
    chmodSync(disk.at('d'), 0o700);
    expect(await list('d/a')).toEqual(['d/a=二', 'd/a=一']);
    expect((await disk.svc.undoRollback('s', id, disk.credential)).errors).toEqual([]);
    expect([read('d/a'), await list('d/a')]).toEqual(['二', ['d/a=一']]);
  });

  it('改过名的，写新名列出改名前后的全部，写旧名给出现在在哪', async () => {
    disk.put('草稿.md', '一');
    await turn(() => disk.files.write('草稿.md', '二'));
    await turn(() => disk.files.move('草稿.md', '定稿.md'));
    await turn(() => disk.files.write('定稿.md', '三'));
    expect(await list('定稿.md')).toEqual(['定稿.md=二', '草稿.md=一']);
    expect((await versionsOf('定稿.md')).movedTo).toBeUndefined();
    // 改名时存过、在新名下换掉时又存过的是同一份，算一份：写它换掉时所在的路径
    expect(await list('草稿.md')).toEqual(['定稿.md=二', '草稿.md=一']);
    expect(await movedTo('草稿.md')).toBe('定稿.md');
  });

  it('旧名上又有了别的文件、挪走的那份删掉了的，不说现在在哪', async () => {
    disk.put('a', '一');
    disk.put('c', '丙');
    await turn(() => disk.files.move('a', 'b'));
    await turn(() => disk.files.move('c', 'a'));
    expect((await versionsOf('a')).movedTo).toBeUndefined();
    expect(await movedTo('c')).toBe('a');
    await turn(() => disk.files.delete('a'));
    expect(await movedTo('c')).toBeUndefined();
    await turn(() => disk.files.write('c', '又一份'));
    expect((await versionsOf('c')).movedTo).toBeUndefined();
    // 别处新建的不相干；旧名上新建了的才不说
    disk.put('x', '一');
    await turn(() => disk.files.move('x', 'y'));
    await turn(() => disk.files.write('z', '别的'));
    expect(await movedTo('x')).toBe('y');
    expect((await versionsOf('x')).movedTo).toMatchObject({ more: false });
    await turn(() => disk.files.write('x', '新的'));
    expect((await versionsOf('x')).movedTo).toBeUndefined();
    // 移到的地方被命令腾空、又移来了别的，那里的不是它
    disk.put('p', '一');
    disk.put('r', '别的');
    await turn(() => disk.files.move('p', 'q'));
    unlinkSync(disk.at('q'));
    await turn(() => disk.files.move('r', 'q'));
    expect(await movedTo('p')).toBeUndefined();
  });

  it('在旧名上建过又删掉的目录不是文件，照样说现在在哪', async () => {
    disk.put('a', '一');
    await turn(() => disk.files.move('a', 'b'));
    await turn(() => disk.files.mkdir('a'));
    expect(await movedTo('a')).toBe('b');
    await turn(() => disk.files.rmdir('a'));
    expect(await movedTo('a')).toBe('b');
  });

  it('删掉之后命令又放了一个、再改名的，接着往前列', async () => {
    disk.put('a', '一');
    await turn(() => disk.files.delete('a'));
    disk.put('a', '二');
    await turn(() => disk.files.move('a', 'b'));
    await turn(() => disk.files.write('b', '三'));
    expect(await list('b')).toEqual(['b=二', 'a=一']);
    expect(await movedTo('a')).toBe('b');
  });

  it('目录搬走之后，里面的文件连同另一个会话的改动都列得出', async () => {
    disk.put('d/季度 报告.md', '一');
    await turn(() => disk.files.write('d/季度 报告.md', '二'), 'web');
    await turn(() => disk.files.move('d/季度 报告.md', 'd/报告.md'), 'child');
    await turn(() => disk.files.write('d/报告.md', '三'), 'im');
    await turn(() => disk.files.move('d', 'e'), 'im');
    await turn(() => disk.files.write('e/报告.md', '四'), 'im');
    expect(await list('e/报告.md')).toEqual(['e/报告.md=三', 'd/报告.md=二', 'd/季度 报告.md=一']);
    expect(await movedTo('d/季度 报告.md')).toBe('e/报告.md');
    expect((await versionsOf('e/报告.md')).versions.map(each => each.record.sessionId)).toEqual(['im', 'im', 'web']);
  });

  it('两个文件互换名字，各自的历史跟着文件走', async () => {
    disk.put('a', '甲');
    disk.put('b', '乙二');
    await turn(() => disk.files.write('a', '甲二'));
    // 大小与修改时间都一样的，按编号分得出
    const { mtime } = statSync(disk.at('a'));
    utimesSync(disk.at('a'), mtime, mtime);
    utimesSync(disk.at('b'), mtime, mtime);
    await turn(async () => {
      await disk.files.move('a', 'c');
      await disk.files.move('b', 'a');
      await disk.files.move('c', 'b');
    });
    // b 上现在是甲：它的两份，与 b 上原来的乙；挪动途中的 c 不另成一份
    expect(await list('b')).toEqual(['b=乙二', 'a=甲二', 'a=甲']);
  });

  it('文件挪来之前，那个位置上别的文件的不算', async () => {
    disk.put('a', '别的');
    disk.put('c', '一');
    await turn(() => disk.files.delete('a'));
    await turn(() => disk.files.move('c', 'a'));
    await turn(() => disk.files.move('a', 'b'));
    await turn(() => disk.files.write('b', '二'));
    expect(await list('b')).toEqual(['b=一']);
    // 随上级目录挪走的也是别的文件
    disk.put('d/a', '别的');
    await turn(() => disk.files.write('d/a', '别的二'));
    await turn(() => disk.files.move('d', 'e'));
    disk.put('d/a', '一');
    await turn(() => disk.files.move('d/a', 'f'));
    expect(await list('f')).toEqual(['d/a=一']);
  });

  it('整个目录改名、连着改两次名之后才改、才删的，写原来的与中间的路径都列得出在那里有过的', async () => {
    disk.put('d/a', '一');
    await turn(() => disk.files.write('d/a', '二'));
    await turn(() => disk.files.move('d', 'e'));
    await turn(() => disk.files.move('e', 'f'));
    await turn(() => disk.files.write('f/a', '三'));
    for (const path of ['d/a', 'e/a']) {
      expect(await list(path)).toEqual(path === 'd/a' ? ['f/a=二', 'd/a=一'] : ['f/a=二']);
      expect((await versionsOf(path)).movedTo).toEqual({ path: 'f/a', gone: false, more: false });
    }
    await turn(() => disk.files.delete('f/a'));
    // 三没在前两处待过
    expect(await list('d/a')).toEqual(['f/a=二', 'd/a=一']);
    expect((await versionsOf('d/a')).movedTo).toEqual({ path: 'f/a', gone: true, more: true });
    expect(await list('f/a')).toEqual(['f/a=三', 'f/a=二', 'd/a=一']);
    // 原来的目录名上又建了一个的，两边各是各的
    await turn(() => disk.files.write('d/a', '另一份'));
    await turn(() => disk.files.write('d/a', '另一份二'));
    expect(await list('d/a')).toEqual(['d/a=另一份', 'd/a：新建的，之前没有这个文件', 'f/a=二', 'd/a=一']);
    expect(await list('f/a')).toEqual(['f/a=三', 'f/a=二', 'd/a=一']);
    // 改名之前没有记过它的，也列得出
    disk.put('g/a', '一');
    await turn(() => disk.files.move('g', 'h'));
    await turn(() => disk.files.move('h', 'i'));
    await turn(() => disk.files.write('i/a', '二'));
    for (const path of ['g/a', 'h/a']) {
      expect(await list(path)).toEqual(['i/a=一']);
      expect(await movedTo(path)).toBe('i/a');
    }
  });

  it('目录改名之后整个删掉的，写原来的路径也写明没有备份', async () => {
    disk.put('d/a', '一');
    await turn(() => disk.files.move('d', 'e'));
    await turn(() => disk.files.delete('e'));
    expect(await list('d/a')).toEqual(['e/a：上级目录整个删掉了，里面的没有备份']);
    // 先单独删掉、移走了的，不在里面
    for (const path of ['g/a', 'g/b']) disk.put(path, '一');
    await turn(() => disk.files.delete('g/a'));
    await turn(() => disk.files.move('g/b', 'b'));
    await turn(() => disk.files.delete('g'));
    expect([await list('g/a'), await list('g/b')]).toEqual([['g/a=一'], ['g/b=一']]);
  });

  it('同一个草稿名反复改成同一个定稿名、中间那份定稿不经文件工具没了的，每一份定稿都列得出', async () => {
    for (const content of ['第一份', '第二份', '第三份']) {
      await turn(() => disk.files.write('草稿', content));
      await turn(() => disk.files.move('草稿', '定稿'));
      unlinkSync(disk.at('定稿'));
    }
    expect((await list('定稿')).filter(each => each.includes('='))).toEqual([
      '草稿=第三份',
      '草稿=第二份',
      '草稿=第一份',
    ]);
  });

  it('一轮开在另一轮里面、先结束的，按各次改动的先后算，不按哪一轮先开', async () => {
    for (const path of ['a', 'x', 'm']) disk.put(path, '一');
    const child = (body: () => Promise<unknown>) => turn(body, 'child');
    await turn(async () => {
      await child(() => disk.files.write('a', '子'));
      await disk.files.move('a', 'b');
      await child(() => disk.files.move('x', 'y'));
      await disk.files.move('y', 'z');
      await disk.files.write('m', '外');
      await child(() => disk.files.write('m', '子'));
      await disk.files.write('m', '外二');
    });
    expect(await list('b')).toEqual(['a=子', 'a=一']);
    expect(await list('a')).toEqual(['a=子', 'a=一']);
    expect(await list('z')).toEqual(['y=一']);
    expect(await movedTo('x')).toBe('z');
    // 里面那一轮之后外面的又改过：以最后收尾的那一轮看到的为准，没有人手改过
    expect(await changed('m', await version('m', '一'))).toBe(false);
  });

  it('随机改、改名、搬目录、删，几轮开在一轮里面：在那里待过的每一份与现在这份文件在别处的每一份都列得出，不重', async () => {
    const names = ['a', 'b', 'd/a', 'd/b', 'e/a', 'e/b'];
    const dirs = ['d', 'e', 'f'];
    for (let seed = 1; seed <= 12; seed++) {
      let state = seed;
      const pick = <T>(from: readonly T[]): T => {
        state = (state * 48271) % 2147483647;
        return from[state % from.length];
      };
      const log: string[] = [];
      /** 此刻在各处的文件，与有过的全部文件；一个文件有过的各份内容，与各在哪待过 */
      const here = new Map<string, Array<{ content: string; paths: Set<string> }>>();
      const all: Array<Array<{ content: string; paths: Set<string> }>> = [];
      const place = (path: string, file: (typeof all)[number]) => {
        here.set(path, file);
        file.at(-1)!.paths.add(path);
      };
      const step = async () => {
        const op = pick(['write', 'write', 'move', 'delete', 'moveDir', 'moveDir'] as const);
        const files = [...here.keys()];
        if (op === 'write') {
          const path = pick(files.length > 0 ? [...names, ...files] : names);
          const content = `${seed}-${log.length}`;
          await disk.files.write(path, content);
          const file = here.get(path) ?? [];
          if (file.length === 0) all.push(file);
          file.push({ content, paths: new Set() });
          place(path, file);
          log.push(`写 ${path}=${content}`);
          return;
        }
        const from = pick(op === 'moveDir' ? dirs : names);
        const to = pick(op === 'moveDir' ? dirs : names);
        const moving = files.filter(path => path === from || path.startsWith(`${from}/`));
        const taken = op === 'moveDir' ? existsSync(disk.at(to)) : here.has(to);
        if (moving.length === 0 || (op !== 'delete' && taken)) return;
        await (op === 'delete' ? disk.files.delete(from) : disk.files.move(from, to));
        log.push(`${op} ${from} ${to}`);
        for (const [path, file] of moving.map(path => [path, here.get(path)!] as const)) {
          here.delete(path);
          if (op !== 'delete') place(to + path.slice(from.length), file);
        }
      };
      for (let round = 0; round < 6; round++)
        await turn(async () => {
          // 外面这一轮先开，它自己的改动在里面几轮之后
          for (let inner = 0; inner < 2; inner++) await turn(step, 'child');
          await step();
        });
      for (const path of [...names, 'f/a', 'f/b']) {
        const listed = (await list(path)).filter(each => each.includes('=')).map(each => each.split('=')[1]);
        const now = here.get(path);
        const kept = [...here.values()].map(file => file.at(-1)!.content);
        const due = all.flatMap(file =>
          file.filter(({ content, paths }) => !kept.includes(content) && (paths.has(path) || file === now)),
        );
        const context = `种子 ${seed}，${path}：${log.join('；')}`;
        expect(listed, context).toEqual(expect.arrayContaining(due.map(({ content }) => content)));
        expect(new Set(listed).size, context).toBe(listed.length);
      }
      for (const path of ['a', 'b', ...dirs]) rmSync(disk.at(path), { recursive: true, force: true });
      await disk.svc.clearAll();
    }
  });

  it('还有一轮在改它的，不说现在的内容改过', async () => {
    disk.put('a', '一');
    await turn(async () => {
      await disk.files.write('a', '外');
      await turn(() => disk.files.write('a', '里'), 'child');
      await disk.files.write('a', '外二');
      expect(await changed('a', await version('a', '一'))).toBe(false);
    });
  });

  it('一轮途中检查点停下之后又改的没有记录，现在的内容与停下时比', async () => {
    disk.put('a', '一');
    await turn(async () => {
      await disk.files.write('a', '二');
      await disk.svc.flushAll();
    });
    const first = await version('a', '一');
    expect(await changed('a', first)).toBe(false);
    await turn(async () => {
      await disk.files.write('a', '二');
      await disk.svc.flushAll();
      await disk.files.write('a', '三');
    });
    expect(await changed('a', first)).toBe(true);
  });

  it('一轮结束时还在写的，等它写完才收尾：比它先收完尾的另一轮看到的样子不作数，不说现在的内容改过', async () => {
    disk.put('a', '一');
    const gate = () => {
      let open!: () => void;
      const opened = new Promise<void>(resolve => {
        open = resolve;
      });
      return { open, opened };
    };
    const [written, ended, storing, released] = [gate(), gate(), gate(), gate()];
    const { store } = disk.svc as unknown as { store(...args: unknown[]): Promise<string> };
    let child!: Promise<unknown>;
    let restoring!: Promise<unknown>;
    const outer = turn(async () => {
      child = turn(async () => {
        await disk.files.write('a', '二');
        written.open();
        await ended.opened;
      }, 'child');
      await written.opened;
      const first = await version('a', '一');
      Object.assign(disk.svc, {
        async store(...args: unknown[]) {
          storing.open();
          await released.opened;
          return store.apply(disk.svc, args);
        },
      });
      restoring = restore('a', first);
      await storing.opened;
    });
    await storing.opened;
    ended.open();
    await child;
    released.open();
    await Promise.all([restoring, outer]);
    expect(read('a')).toBe('一');
    expect(await changed('a', await version('a', '二'))).toBe(false);
  });

  it('收尾的时刻取在等改动做完之后、看样子之前', async () => {
    disk.put('a', '一');
    const tick = async () => {
      await new Promise(resolve => setTimeout(resolve, 5));
      return Date.now();
    };
    /** 收尾时看样子的时刻 */
    let looked = 0;
    const view = disk.storage.local(disk.credential);
    const files: MutationReader = {
      createReadStream: path => view.createReadStream(path),
      async lstat(path) {
        looked = await tick();
        return view.lstat(path);
      },
    };
    const ledger = new Ledger();
    const report = await ledger.record(files, disk.at('a'), 'write', undefined, async () => ({ blob: '0.bin' }));
    const settling = ledger.settle((path, err) => expect.fail(`${path}: ${err}`));
    const writing = await tick();
    await report('done');
    const { settledAt } = await settling;
    expect(settledAt).toBeGreaterThanOrEqual(writing);
    expect(settledAt).toBeLessThan(looked);
  });

  it('时钟往回拨过、同一毫秒里的几次改动，照样按做的先后列', async () => {
    vi.useFakeTimers({ toFake: ['Date'], now: 1_000_000 });
    try {
      disk.put('a', '零');
      for (const [i, session] of ['s', 'child', 's', 'child'].entries()) {
        vi.setSystemTime(1_000_000 - Math.floor(i / 2) * 1000);
        await turn(() => disk.files.write('a', String(i)), session);
      }
      expect(await list('a')).toEqual(['a=2', 'a=1', 'a=0', 'a=零']);
    } finally {
      vi.useRealTimers();
    }
  });

  it('同一个草稿名反复用的，各自的历史不混；删掉又恢复再改名的，接着往前列', async () => {
    for (const each of ['甲', '乙']) {
      await turn(async () => {
        await disk.files.write('草稿', each);
        await disk.files.move('草稿', each);
      });
      await turn(() => disk.files.write(each, `${each}二`));
    }
    expect(await list('乙')).toEqual(['乙=乙', '草稿：新建的，之前没有这个文件']);
    await turn(() => disk.files.delete('甲'));
    const gone = await version('甲', '甲二');
    await turn(() => restore('甲', gone));
    await turn(() => disk.files.move('甲', '丙'));
    expect(await list('丙')).toEqual([
      '甲=甲二',
      '甲：新建的，之前没有这个文件',
      '甲=甲二',
      '甲=甲',
      '草稿：新建的，之前没有这个文件',
    ]);
  });

  it('整个目录删掉的，里面的文件写明没有备份', async () => {
    disk.put('dir/x', '一');
    await turn(() => disk.files.write('dir/x', '二'));
    await turn(() => disk.files.delete('dir'));
    expect(await list('dir/x')).toEqual(['dir/x：上级目录整个删掉了，里面的没有备份', 'dir/x=一']);
    // 没经文件工具动过的也写明
    expect(await list('dir/y')).toEqual(['dir/y：上级目录整个删掉了，里面的没有备份']);
  });

  it('清单已经落盘、提交还没返回的回合只算一次', async () => {
    const { svc, disk: stored, files, storage } = makeCheckpointService();
    stored.set('/w/a.txt', '一');
    const write = storage.writeFile;
    let seen: string[] = [];
    storage.writeFile = async (uri: string, data: string | Uint8Array) => {
      await write(uri, data);
      if (uri.endsWith('/manifest.json')) seen = (await svc.history()).map(({ record }) => record.id);
    };
    await svc.runTurn('t1', 's1', () => files.writeFile('/w/a.txt', '二'));
    expect(seen).toEqual(['t1']);
  });

  it('清单是以前的版本写的（没有收尾的时刻、各次改动没有时刻）：不算它，也不打乱别的先后', async () => {
    const { svc, disk: stored, files } = makeCheckpointService();
    const old = (turnId: string, startedAt: number) =>
      stored.set(
        `ws:/checkpoints/s0/${turnId}/manifest.json`,
        JSON.stringify({
          turnId,
          sessionId: 's0',
          startedAt,
          files: Array.from({ length: 6 }, () => ({ uri: 'self:/a.txt', action: 'write', blob: '0.bin' })),
          undo: { items: [] },
        }),
      );
    old('old-1', 1);
    old('old-2', Date.now() + 60_000);
    stored.set('/w/a.txt', '一');
    for (const [i, content] of ['二', '三', '四'].entries())
      await svc.runTurn(`t${i}`, 's1', () => files.writeFile('/w/a.txt', content));
    const { versions } = lineage(await svc.history(), '/w/a.txt');
    expect(await Promise.all(versions.map(async each => String(await svc.read(each as Backup))))).toEqual([
      '三',
      '二',
      '一',
    ]);
    expect(await svc.turns('s0')).toEqual([]);
  });

  it('命令改过名的，写新名列不出改名之前的，写旧名照样列', async () => {
    disk.put('a', '一');
    await turn(() => disk.files.write('a', '二'));
    renameSync(disk.at('a'), disk.at('b'));
    expect([await list('b'), await list('a')]).toEqual([[], ['a=一']]);
  });

  it.runIf(foldsCase(process.platform))('不分大小写的平台上，大小写写得不同也找得到', async () => {
    disk.put('Dir/Note.md', '一');
    await turn(() => disk.files.write('Dir/Note.md', '二'));
    await turn(() => disk.files.move('dir', 'e'));
    expect(await list('dir/note.md')).toEqual(['Dir/Note.md=一']);
    expect(await list('E/note.MD')).toEqual(['Dir/Note.md=一']);
    expect(await movedTo('dir/note.md')).toBe('e/Note.md');
    expect(await near('E')).toEqual(['e/Note.md']);
    // 只改了大小写的，手改过的看得出；同一目录下只算一个，写现在的名字
    disk.put('读我.txt', '一');
    await turn(() => disk.files.write('读我.txt', '二'));
    renameSync(disk.at('读我.txt'), disk.at('读我.TXT'));
    writeFileSync(disk.at('读我.TXT'), '手改的');
    expect(await changed('读我.TXT', await version('读我.TXT', '一'))).toBe(true);
    expect(await near('没有的')).toEqual(['读我.TXT']);
  });
});

describe('恢复', () => {
  it('恢复之后回到那一份，恢复前的内容列在最前，再恢复它就回来', async () => {
    disk.put('a', '一');
    await turn(() => disk.files.write('a', '二'));
    const first = await version('a', '一');
    let done: Awaited<ReturnType<typeof restore>>;
    const id = await turn(async () => {
      done = await restore('a', first);
    });
    expect(read('a')).toBe('一');
    expect(await list('a')).toEqual(['a=二', 'a=一']);
    expect(done!.before).toEqual({ version: `${id}/0.bin`, size: 3 });
    const before = await version('a', '二');
    expect(before.id).toBe(done!.before!.version);
    await turn(() => restore('a', before));
    expect(read('a')).toBe('二');
  });

  it('同一轮里先改、手改、再恢复，中间那份列得出，回滚这一轮仍回到这一轮之前', async () => {
    disk.put('a', '一');
    await turn(() => disk.files.write('a', '二'));
    const first = await version('a', '一');
    const id = await turn(async () => {
      await disk.files.write('a', '三');
      writeFileSync(disk.at('a'), '三又手改');
      // 这一轮还没结束，没有可比的样子：不说手改过
      const before = { version: `t${turns}/1.bin`, size: 12 };
      expect(await restore('a', first)).toEqual({ path: disk.at('a'), written: true, before, changed: false });
    });
    expect(read('a')).toBe('一');
    expect(await list('a')).toEqual(['a=三又手改', 'a=二', 'a=一']);
    expect(String(await disk.svc.read(await version('a', '三又手改')))).toBe('三又手改');
    expect((await version('a', '三又手改')).id).toBe(`${id}/1.bin`);
    expect(await rollback(id)).toMatchObject({ errors: [], conflicts: [] });
    expect(read('a')).toBe('二');
    expect(await list('a')).toEqual(['a=一', 'a=三又手改', 'a=二', 'a=一']);
  });

  it('同一轮里改完再恢复，每一行的 from 都不晚于 to', async () => {
    disk.put('a', '一');
    await turn(() => disk.files.write('a', '二'));
    const first = await version('a', '一');
    await turn(async () => {
      await new Promise(resolve => setTimeout(resolve, 20));
      await disk.files.write('a', '三');
      await restore('a', first);
    });
    const { versions } = await versionsOf('a');
    expect(versions).toHaveLength(3);
    for (const { at, saved } of versions as Backup[]) expect(Date.parse(saved.mtime)).toBeLessThanOrEqual(at);
  });

  it('一轮里新建又恢复的，恢复前的内容照样存下，回滚照样删掉新建的', async () => {
    disk.put('a', '一');
    await turn(() => disk.files.delete('a'));
    const first = await version('a', '一');
    const id = await turn(async () => {
      await disk.files.write('a', '新建的');
      await restore('a', first);
      await disk.files.move('a', 'b');
    });
    expect(await list('b')).toEqual(['a=新建的', 'a：新建的，之前没有这个文件', 'a=一']);
    expect(await rollback(id)).toMatchObject({ errors: [], conflicts: [] });
    expect(disk.tree()).toEqual({});
  });

  it('删掉的恢复后建回来，权限位照旧，上级目录一起建，没有恢复前的那一份', async () => {
    disk.put('bin/run.sh', 'echo 一');
    chmodSync(disk.at('bin/run.sh'), 0o755);
    await turn(async () => {
      await disk.files.delete('bin/run.sh');
      await disk.files.rmdir('bin');
    });
    const gone = await version('bin/run.sh', 'echo 一');
    const id = await turn(async () => {
      const path = disk.at('bin/run.sh');
      expect(await restore('bin/run.sh', gone)).toEqual({ path, written: true, before: undefined, changed: false });
    });
    expect(read('bin/run.sh')).toBe('echo 一');
    expect(statSync(disk.at('bin/run.sh')).mode & 0o777).toBe(0o755);
    await rollback(id);
    expect(disk.tree()).toEqual({});
  });

  it('现在的内容超过上限时不写，文件一个字节不变；先移走再恢复做得成', async () => {
    disk.put('a', '一');
    await turn(() => disk.files.write('a', '二'));
    const first = await version('a', '一');
    disk.put('a', BIG);
    const id = await turn(async () => {
      await expect(restore('a', first)).rejects.toThrow(
        '没有恢复，文件没动：现在的内容太大（1.5 KB，上限 1 KB），存不下。要恢复，先用 file_move 把现在这份挪开，再恢复',
      );
    });
    expect(read('a')).toBe(BIG);
    expect(await disk.svc.getManifest('s', id)).toBeNull();
    await turn(async () => {
      await disk.files.move('a', 'a.big');
      await restore('a', first);
    });
    expect([read('a'), read('a.big')]).toEqual(['一', BIG]);
  });

  it('现在的内容读不出时不写，写明原因', async () => {
    disk.put('a', '一');
    await turn(() => disk.files.write('a', '二'));
    const first = await version('a', '一');
    chmodSync(disk.at('a'), 0o200);
    await turn(() =>
      expect(restore('a', first)).rejects.toThrow(/^没有恢复，文件没动：现在的内容读不出（.*EACCES.*），存不下$/),
    );
    chmodSync(disk.at('a'), 0o644);
    expect(read('a')).toBe('二');
  });

  it('备份写不进时恢复、写、删、移都不做，照实报；存储给的原因里有备份在哪，只写进日志', async () => {
    disk.put('a', '一');
    await turn(() => disk.files.write('a', '二'));
    const first = await version('a', '一');
    const kept = await disk.storage.resolveLocalPath('data:/checkpoints/s');
    chmodSync(kept, 0o500);
    const failed = new Error('文件没动：备份没存下，原因在日志里');
    await turn(async () => {
      for (const change of [
        () => restore('a', first),
        () => disk.files.write('a', '三'),
        () => disk.files.delete('a'),
        () => disk.files.move('a', 'b'),
      ])
        await expect(change()).rejects.toThrow(failed);
    });
    chmodSync(kept, 0o700);
    expect(disk.warnings).toContainEqual(expect.stringMatching(/EACCES.*checkpoints/));
    expect(read('a')).toBe('二');
  });

  it('旧版本的记录列不出时照实报；存储给的原因里有它在哪，只写进日志', async () => {
    disk.put('a', '一');
    await turn(() => disk.files.write('a', '二'));
    const kept = await disk.storage.resolveLocalPath('data:/checkpoints');
    chmodSync(kept, 0o300);
    await expect(disk.svc.history()).rejects.toThrow(new Error('旧版本的记录读不出，原因在日志里'));
    chmodSync(kept, 0o700);
    expect(disk.warnings).toContainEqual(expect.stringMatching(/EACCES.*checkpoints/));
  });

  it('写不进时不留下这一份：这一轮之前的照旧列着', async () => {
    disk.put('d/a', '一');
    await turn(() => disk.files.write('d/a', '二'));
    const first = await version('d/a', '一');
    await turn(async () => {
      await disk.files.write('d/a', '三');
      chmodSync(disk.at('d'), 0o500);
      await expect(restore('d/a', first)).rejects.toThrow('EACCES');
      chmodSync(disk.at('d'), 0o700);
    });
    expect(read('d/a')).toBe('三');
    expect(await list('d/a')).toEqual(['d/a=二', 'd/a=一']);
  });

  it('备份读不出的照实报，不写出备份在哪，文件不动', async () => {
    disk.put('a', '一');
    const id = await turn(() => disk.files.write('a', '二'));
    const first = await version('a', '一');
    const blob = await disk.storage.resolveLocalPath(`data:/checkpoints/s/${id}/blobs/0.bin`);
    chmodSync(blob, 0o200);
    const unreadable = new Error('这一份旧版本的备份读不出，原因在日志里');
    await turn(() => expect(restore('a', first)).rejects.toThrow(unreadable));
    chmodSync(blob, 0o600);
    expect(disk.warnings).toContainEqual(expect.stringMatching(/EACCES.*0\.bin/));
    // 清单还在、备份没了的，同清理掉的
    unlinkSync(blob);
    await turn(() => expect(restore('a', first)).rejects.toThrow('这个文件没有这一份旧版本'));
    expect(read('a')).toBe('二');
  });

  it('一轮里过大的文件被盖过之后再恢复，现在的内容存得下就恢复，回滚照实报这一个恢复不了', async () => {
    disk.put('c', '一');
    await turn(() => disk.files.write('c', '二'));
    const first = await version('c', '一');
    disk.put('c', BIG);
    const id = await turn(async () => {
      await disk.files.write('c', '小');
      await restore('c', first);
    });
    expect(await list('c')).toEqual(['c=小', 'c：之前的内容没有备份：文件过大', 'c=一']);
    expect(await rollback(id)).toMatchObject({ errors: [{ path: disk.at('c') }], conflicts: [] });
    expect(read('c')).toBe('一');
  });

  it('一轮里移走的大文件被命令改小之后再恢复，命令写的那份存得下', async () => {
    disk.put('a', '一');
    await turn(() => disk.files.write('a', '二'));
    const first = await version('a', '一');
    disk.put('a', BIG);
    await turn(async () => {
      await disk.files.move('a', 'b');
      writeFileSync(disk.at('b'), '命令写的');
      await restore('b', first);
    });
    expect(read('b')).toBe('一');
    expect((await list('b'))[0]).toBe('b=命令写的');
  });

  it('手改过的看得出，没手改的、没有可比的不说', async () => {
    disk.put('a', '一');
    await turn(() => disk.files.write('a', '二'));
    const first = await version('a', '一');
    expect(await changed('a', first)).toBe(false);
    writeFileSync(disk.at('a'), '一改');
    // 最近一轮改的是别的文件，也比得出
    await turn(() => disk.files.write('别的', '一'));
    expect(await changed('a', first)).toBe(true);
    // 改名之后照样比得出
    await turn(() => disk.files.move('a', 'b'));
    writeFileSync(disk.at('b'), '一又改');
    expect(await changed('b', first)).toBe(true);
    // 随目录挪走的，记录里没有它自己的样子
    disk.put('d/a', '一');
    await turn(() => disk.files.write('d/a', '二'));
    await turn(() => disk.files.move('d', 'e'));
    writeFileSync(disk.at('e/a'), '改了');
    expect(await changed('e/a', await version('e/a', '一'))).toBe(false);
    // 上级目录搬走、别的目录搬来的，更早记下的不是它的样子
    disk.put('g/a', '一');
    await turn(() => disk.files.write('g/a', '二'));
    const kept = await version('g/a', '一');
    await turn(() => disk.files.move('g', 'h'));
    expect(await changed('g/a', kept)).toBe(false);
    disk.put('i/a', '别的');
    await turn(() => disk.files.move('g', 'j'));
    await turn(() => disk.files.move('i', 'g'));
    expect(await changed('g/a', kept)).toBe(false);
  });

  it('回滚过的，拿回滚完的样子比；之后又有一轮改过的，拿那一轮的比', async () => {
    disk.put('a', '一');
    await rollback(await turn(() => disk.files.write('a', '二')));
    expect(await changed('a', await version('a', '二'))).toBe(false);
    expect(read('a')).toBe('二');
    expect(await changed('a', await version('a', '一'))).toBe(false);
  });

  it('内容与权限位都一样时不写，这一轮没有改动记录；只差权限位的照写', async () => {
    disk.put('a', '一');
    await turn(() => disk.files.write('a', '二'));
    const first = await version('a', '一');
    writeFileSync(disk.at('a'), '一');
    const id = await turn(async () => {
      expect(await restore('a', first)).toMatchObject({ path: disk.at('a'), written: false });
    });
    expect(await disk.svc.getManifest('s', id)).toBeNull();
    chmodSync(disk.at('a'), 0o600);
    await turn(() => restore('a', first));
    expect(statSync(disk.at('a')).mode & 0o777).toBe(first.saved.mode);
  });

  it('同一批里又改又恢复同一个文件，三份内容都在', async () => {
    disk.put('a', '一');
    await turn(() => disk.files.write('a', '二'));
    const first = await version('a', '一');
    for (const batch of [
      () => [disk.files.write('a', '三'), restore('a', first)],
      () => [restore('a', first), disk.files.write('a', '三')],
    ]) {
      await turn(() => disk.files.write('a', '二'));
      await turn(() => Promise.all(batch()));
      const kept = (await list('a')).map(each => each.slice(2));
      expect([...kept, read('a')]).toEqual(expect.arrayContaining(['一', '二', '三']));
    }
  });

  it('二进制按字节恢复', async () => {
    const png = Buffer.from([0x89, 0x50, 0x4e, 0x47, 0x0d, 0x0a, 0x1a, 0x0a, 0xff, 0x00, 0xfe]);
    writeFileSync(disk.at('a.png'), png);
    await turn(() => disk.files.delete('a.png'));
    const [kept] = (await versionsOf('a.png')).versions as Backup[];
    await turn(() => restore('a.png', kept));
    expect(readFileSync(disk.at('a.png')).equals(png)).toBe(true);
  });

  it('路径现在是链接时不写，链接指着的文件也不动', async () => {
    disk.put('a', '一');
    disk.put('other', '别的');
    await turn(() => disk.files.write('a', '二'));
    const first = await version('a', '一');
    unlinkSync(disk.at('a'));
    symlinkSync('other', disk.at('a'));
    await turn(() => expect(restore('a', first)).rejects.toThrow('符号链接'));
    expect(disk.tree()).toEqual({ a: '-> other', other: '别的' });
  });

  it('备份已经清理掉的不写', async () => {
    disk.put('a', '一');
    const id = await turn(() => disk.files.write('a', '二'));
    const first = await version('a', '一');
    await turn(async () => {
      await disk.storage.delete(`data:/checkpoints/s/${id}`);
      await expect(restore('a', first)).rejects.toThrow('这个文件没有这一份旧版本：写错了，或已经清理掉');
    });
    expect(read('a')).toBe('二');
  });

  it('写之前检查点关了的不写，上级目录也不建；已经在存现在的内容的，关的时候等它写完，存下的列得出', async () => {
    disk.put('d/a', '一');
    await turn(() => disk.files.write('d/a', '二'));
    const first = await version('d/a', '一');
    const { read: readBackup } = disk.svc;
    await turn(async () => {
      disk.svc.read = async each => {
        const data = await readBackup.call(disk.svc, each);
        await disk.svc.flushAll();
        return data;
      };
      await expect(restore('d/a', first)).rejects.toThrow('没有恢复，文件没动：这一轮的备份已经收尾');
      disk.svc.read = readBackup;
      await expect(restore('d/a', first)).rejects.toThrow('没有恢复，文件没动：这一轮的备份已经收尾');
    });
    expect(read('d/a')).toBe('二');

    let closing: Promise<void> | undefined;
    const { store } = disk.svc as unknown as { store(...args: unknown[]): Promise<string> };
    Object.assign(disk.svc, {
      store(...args: unknown[]) {
        closing = disk.svc.flushAll();
        return store.apply(disk.svc, args);
      },
    });
    await turn(async () => {
      expect(await restore('d/a', first)).toMatchObject({ written: true, before: { size: 3 } });
      await closing;
      expect(await list('d/a')).toEqual(['d/a=二', 'd/a=一']);
    });
    expect(read('d/a')).toBe('一');
  });

  it('不在记着的一轮里、这一轮已经结束的不恢复，上级目录也不建', async () => {
    disk.put('d/a', '一');
    await turn(async () => {
      await disk.files.delete('d/a');
      await disk.files.rmdir('d');
    });
    const gone = await version('d/a', '一');
    await expect(restore('d/a', gone)).rejects.toThrow('没有恢复，文件没动：这个会话不记检查点，恢复前的内容存不下');
    let late: Promise<unknown> = Promise.resolve();
    await turn(async () => {
      late = new Promise(resolve => setTimeout(resolve, 50)).then(() => restore('d/a', gone));
      late.catch(() => {});
    });
    await expect(late).rejects.toThrow('没有恢复，文件没动：这一轮的备份已经收尾');
    expect(disk.tree()).toEqual({});
  });

  it('临时目录下的不恢复', async () => {
    disk.put('a', '一');
    await turn(() => disk.files.write('a', '二'));
    const first = await version('a', '一');
    const tmp = await disk.storage.resolveLocalPath('tmp:/');
    writeFileSync(join(tmp, 'a'), '临时的');
    await turn(async () => {
      for (const path of ['a', 'deep/a'])
        await expect(disk.svc.restore(disk.credential, join(tmp, path), first)).rejects.toThrow(
          '没有恢复，文件没动：临时目录下的文件不留备份',
        );
    });
    expect(readFileSync(join(tmp, 'a'), 'utf-8')).toBe('临时的');
    expect(existsSync(join(tmp, 'deep'))).toBe(false);
  });
});

describe('隔离档', () => {
  beforeEach(async () => {
    await disk.close();
    disk = await realDiskCheckpoint('isolated');
  });
  /** 批一次：整个换掉 path */
  const approve = (path: string) =>
    disk.credential.require([{ effect: 'write', path: disk.at(path), whole: true }], async () => ({ ok: true }));
  /** 列出来的各份内容，现在这一份不算 */
  const contents = async (path: string) => {
    const { versions } = lineage(await disk.svc.history(), disk.at(path));
    const now = await disk.storage.local(disk.credential).lstat(disk.at(path));
    return Promise.all(distinct(versions, now).map(async each => 'saved' in each && String(await disk.svc.read(each))));
  };

  it('移到命令不批就写不了的位置，文件另写过一份：内容没变，不多列一份，也不当成改过', async () => {
    const hook = '.git/hooks/pre-commit';
    disk.put('草稿', '一');
    disk.put('d/x', '甲');
    await turn(() => disk.files.move('草稿', '定稿'));
    await turn(() => disk.files.move('d/x', 'd/y'));
    await approve(hook);
    await turn(() => disk.files.move('定稿', hook));
    await approve('.claude');
    await turn(() => disk.files.move('d', '.claude'));
    expect([await contents(hook), await contents('.claude/y')]).toEqual([[], []]);
    await turn(() => disk.files.write(hook, '二'));
    await turn(() => disk.files.write('.claude/y', '乙'));
    expect([await contents(hook), await contents('.claude/y')]).toEqual([['一'], ['甲']]);
    // 恢复出来的就是那一份，也不说改过
    for (const [path, content] of [
      [hook, '一'],
      ['.claude/y', '甲'],
    ]) {
      expect(await changed(path, await version(path, content))).toBe(false);
      expect(read(path)).toBe(content);
    }
    // 移进去之后手改过的，照样看得出
    disk.put('e', '一');
    const last = '.git/hooks/post-commit';
    await approve(last);
    await turn(() => disk.files.move('e', last));
    writeFileSync(disk.at(last), '手改的');
    expect(await contents(last)).toEqual(['一']);
    expect(await changed(last, await version(last, '一'))).toBe(true);
  });

  it('移到那里时另写过一份，命令给原来那一份建的硬链接之后改了名：硬链接现在这一份不算旧版本', async () => {
    const hook = '.git/hooks/pre-commit';
    disk.put('草稿', '一');
    linkSync(disk.at('草稿'), disk.at('硬链接'));
    await approve(hook);
    await turn(() => disk.files.move('草稿', hook));
    await turn(() => disk.files.move('硬链接', '改了名'));
    expect(await contents('改了名')).toEqual([]);
  });
});
