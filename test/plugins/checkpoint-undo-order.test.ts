import { chmodSync, mkdirSync, renameSync, rmSync } from 'node:fs';
import { join } from 'node:path';
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import { foldsCase } from '../../packages/api-reach/src/index.js';
import { realDiskCheckpoint } from '../fixtures/real-disk-checkpoint.js';

// ════════════════════════════════════════════════════════════
// 几轮各自回滚过之后的撤销，真磁盘。撤一轮，要求它回滚之前就有、又与它动过同一处的各轮，回滚没回滚都与它刚回滚完时一样；不一样的什么都
// 不动，写明先撤销或先回滚哪一轮。照着写明的做，回滚之前的各份都拿得回来。
// ════════════════════════════════════════════════════════════

let disk: Awaited<ReturnType<typeof realDiskCheckpoint>>;
beforeEach(async () => {
  disk = await realDiskCheckpoint();
});
afterEach(() => {
  vi.restoreAllMocks();
  return disk.close();
});

const none = { errors: [], conflicts: [] };
/** 什么都没动，先动 turnId 那一轮 */
const blocked = (turnId: string, first: 'undo' | 'rollback') => ({
  ...none,
  errors: [''],
  blockedBy: { turnId, first },
});

const write = (path: string, content: string) => disk.files.write(path, content);
/** 逐轮回滚，都没有报错与冲突 */
const rollback = async (...turns: string[]) => {
  for (const turn of turns) expect(await disk.rollbackTurn(turn)).toMatchObject(none);
};
/** 撤销 turn，被挡住的先照写明的做，做到撤成为止；交回做过的各步 */
async function undoAsTold(turn: string): Promise<string[]> {
  const { blockedBy, errors, conflicts } = await disk.undoTurn(turn);
  if (!blockedBy) {
    expect({ errors, conflicts }).toEqual(none);
    return [`撤销 ${turn}`];
  }
  if (blockedBy.first === 'undo') return [...(await undoAsTold(blockedBy.turnId)), ...(await undoAsTold(turn))];
  await rollback(blockedBy.turnId);
  return [`回滚 ${blockedBy.turnId}`, ...(await undoAsTold(turn))];
}

describe('动过同一处的几轮，撤销照回滚的倒序', () => {
  it.each<[string, () => Promise<unknown>, () => Promise<unknown>]>([
    ['同一个文件两轮各改一次', () => disk.files.write('d/x', 'x1'), () => disk.files.write('d/x', 'x2')],
    ['在目录里写新文件；给目录改名', () => disk.files.write('d/new', 'n1'), () => disk.files.move('d', 'f')],
    ['改文件；给它的目录改名', () => disk.files.write('d/x', 'x1'), () => disk.files.move('d', 'f')],
    ['给目录改名；改里面的文件', () => disk.files.move('d', 'f'), () => disk.files.write('f/x', 'x2')],
    ['建目录；在里面写', () => disk.files.mkdir('k/e'), () => disk.files.write('k/e/x', 'x2')],
    ['删文件；删掉它的目录', () => disk.files.delete('d/x'), () => disk.files.rmdir('d')],
  ])('%s，从后往前回滚：先撤后一轮的不动，写明先撤前一轮；照着做，同回滚之前一样', async (_what, first, second) => {
    disk.put('d/x', 'x0');
    await disk.chat('t1', first);
    await disk.chat('t2', second);
    const done = disk.tree();
    await rollback('t2', 't1');
    const rolled = disk.tree();
    expect(await disk.undoTurn('t2')).toEqual({ tree: rolled, ...blocked('t1', 'undo') });
    expect(disk.reasons()).toEqual([
      '先撤销「t1」那一轮的回滚：它是后来才回滚的，与要撤销的改过同一处。这次什么都没动',
    ]);
    expect(await undoAsTold('t2')).toEqual(['撤销 t1', '撤销 t2']);
    expect(disk.tree()).toEqual(done);
  });

  it('同一毫秒里回滚的两轮也分得出先后', async () => {
    disk.put('a', 'a0');
    await disk.chat('t1', () => disk.files.write('a', 'a1'));
    await disk.chat('t2', () => disk.files.write('a', 'a2'));
    const clock = vi.spyOn(Date, 'now').mockReturnValue(Date.now() + 10);
    await rollback('t2', 't1');
    clock.mockRestore();
    expect(await disk.undoTurn('t2')).toMatchObject(blocked('t1', 'undo'));
  });

  it('时钟往回拨过之后回滚的，排在先前的撤销之后', async () => {
    await disk.chat('t1', () => write('a', 'a1'));
    await disk.chat('t2', () => write('b', 'b2'));
    await rollback('t1', 't2');
    await undoAsTold('t1');
    await disk.chat('t3', () => write('a', 'a3'));
    vi.spyOn(Date, 'now').mockReturnValue(Date.now() - 3_600_000);
    await rollback('t3', 't1');
    expect(await undoAsTold('t3')).toEqual(['撤销 t1', '撤销 t3']);
  });

  it('隔着几轮的写明最晚回滚的那一轮；不要紧的一轮不挡', async () => {
    disk.put('a', 'a0');
    for (const n of [1, 2, 3]) await disk.chat(`t${n}`, () => disk.files.write('a', `a${n}`));
    await disk.chat('t4', () => disk.files.write('b', 'b'));
    await rollback('t3', 't2', 't1', 't4');
    expect(await disk.undoTurn('t3')).toMatchObject(blocked('t1', 'undo'));
    expect(await undoAsTold('t3')).toEqual(['撤销 t1', '撤销 t2', '撤销 t3']);
    expect(disk.tree()).toEqual({ a: 'a3' });
  });

  it('撤销过、又回滚的，按这一次回滚的先后：在它之前回滚的不挡', async () => {
    await disk.chat('t1', () => disk.files.write('a', 'a1'));
    await rollback('t1');
    await disk.chat('t2', () => disk.files.write('a', 'a2').then(() => disk.files.write('b', 'b2')));
    await rollback('t2');
    await disk.chat('t3', () => disk.files.write('b', 'b3'));
    await rollback('t3');
    expect(await undoAsTold('t1')).toEqual(['撤销 t1']);
    await rollback('t1');
    expect(await undoAsTold('t1')).toEqual(['撤销 t1']);
  });

  it('回滚时按目录移回之后的路径动的，也算动过那里', async () => {
    disk.put('d/x', 'x0');
    await disk.chat('t1', () => disk.files.move('d', 'f'));
    await disk.chat('t2', () => disk.files.write('f/x', 'x2'));
    await rollback('t1');
    await disk.chat('t3', () => disk.files.write('d/x', 'x3'));
    const done = disk.tree();
    await rollback('t3', 't2');
    expect(await disk.undoTurn('t3')).toMatchObject(blocked('t2', 'undo'));
    expect(await undoAsTold('t3')).toEqual(['撤销 t2', '撤销 t3']);
    expect(disk.tree()).toEqual(done);
  });

  it.skipIf(!foldsCase(process.platform))('目录名只改了大小写的，算同一处', async () => {
    disk.put('d/x', 'x0');
    await disk.chat('t1', () => disk.files.write('d/x', 'x1'));
    renameSync(disk.at('d'), disk.at('D'));
    await disk.chat('t2', () => disk.files.write('D/x', 'x2'));
    await rollback('t2');
    renameSync(disk.at('D'), disk.at('d'));
    await rollback('t1');
    expect(await disk.undoTurn('t2')).toMatchObject(blocked('t1', 'undo'));
  });

  it('那一轮说的话删掉了的，写它开始的时刻', async () => {
    await disk.chat('t1', () => disk.files.write('a', 'a1'));
    await disk.chat('t2', () => disk.files.write('a', 'a2'));
    await rollback('t2');
    await disk.svc.rollback('chat', 't1', 'code-and-chat', disk.credential);
    expect(await disk.undoTurn('t2')).toMatchObject(blocked('t1', 'undo'));
    expect(disk.reasons()[0]).toMatch(/^先撤销20\d\d.*\d:\d\d 那一轮的回滚/);
  });

  it('那一轮说的话读不出的也写时刻；很长的只写开头几个字', async () => {
    const long = '1234567890'.repeat(3);
    await disk.chat(long, () => disk.files.write('a', 'a1'));
    await disk.chat('t2', () => disk.files.write('a', 'a2'));
    await rollback('t2', long);
    expect(await disk.undoTurn('t2')).toMatchObject(blocked(long, 'undo'));
    expect(disk.reasons()[0]).toMatch(/^先撤销「(1234567890){2}…」那一轮的回滚/);
    vi.spyOn(disk.svc, 'asked').mockRejectedValueOnce(new Error('连不上'));
    expect(await disk.undoTurn('t2')).toMatchObject(blocked(long, 'undo'));
    expect(disk.reasons()[0]).toMatch(/^先撤销20\d\d.*\d:\d\d 那一轮的回滚/);
  });

  it('撤销没做成、还留着的一轮照样挡着', async () => {
    disk.put('d/x', 'x0');
    await disk.chat('t1', () => disk.files.write('d/x', 'x1'));
    await disk.chat('t2', () => disk.files.write('d/x', 'x2'));
    await rollback('t2', 't1');
    chmodSync(disk.at('d'), 0o555);
    expect((await disk.undoTurn('t1')).errors).toEqual(['d/x']);
    chmodSync(disk.at('d'), 0o755);
    expect(await disk.undoTurn('t2')).toMatchObject(blocked('t1', 'undo'));
    expect(await undoAsTold('t2')).toEqual(['撤销 t1', '撤销 t2']);
    expect(disk.tree()).toEqual({ 'd/': null, 'd/x': 'x2' });
  });

  it('挡着的一轮要放回去的地方有了别的东西、撤不成：不留着等下一次，也不再挡', async () => {
    await disk.chat('t1', () => disk.files.write('e/x', 'x1'));
    await disk.chat('t2', () => disk.files.delete('e/x').then(() => disk.files.write('b', 'b2')));
    await rollback('t2', 't1');
    disk.put('e', '手放的');
    expect(await disk.undoTurn('t1')).toEqual({ tree: { e: '手放的' }, errors: ['e/x'], conflicts: ['e'] });
    expect((await disk.svc.turns('chat')).map(({ undo }) => undo)).toEqual([true, false]);
    expect((await disk.undoTurn('t2')).tree).toEqual({ b: 'b2', e: '手放的' });
  });

  it('挡着的一轮之后又被改过、撤不成：不再挡，撤后一轮时照样比', async () => {
    disk.put('a', 'a0');
    await disk.chat('t1', () => disk.files.write('a', 'a1'));
    await disk.chat('t2', () => disk.files.write('a', 'a2').then(() => disk.files.write('b', 'b2')));
    await rollback('t2', 't1');
    disk.put('a', '手改的');
    expect((await disk.undoTurn('t1')).conflicts).toEqual(['a']);
    expect(await disk.undoTurn('t2')).toEqual({ tree: { a: '手改的', b: 'b2' }, errors: [], conflicts: ['a'] });
  });
});

describe('没动过同一处的几轮，撤哪一轮都行', () => {
  it('从后往前回滚，先撤后一轮', async () => {
    await disk.chat('t1', () => disk.files.write('d/a', 'a'));
    await disk.chat('t2', () => disk.files.write('e/a', 'a'));
    await rollback('t2', 't1');
    expect(await disk.undoTurn('t2')).toEqual({ tree: { 'e/': null, 'e/a': 'a' }, ...none });
    expect(await disk.undoTurn('t1')).toEqual({ tree: { 'd/': null, 'd/a': 'a', 'e/': null, 'e/a': 'a' }, ...none });
  });

  it('回滚一轮，新跑一轮再回滚，来回撤销、回滚：从不互相挡着', async () => {
    await disk.chat('t1', () => disk.files.write('a', 'a'));
    await rollback('t1');
    await disk.chat('t2', () => disk.files.write('b', 'b'));
    await rollback('t2');
    for (const turn of ['t1', 't2']) expect(await undoAsTold(turn)).toEqual([`撤销 ${turn}`]);
    await rollback('t1', 't2');
    for (const turn of ['t1', 't2']) expect(await undoAsTold(turn)).toEqual([`撤销 ${turn}`]);
    expect(disk.tree()).toEqual({ a: 'a', b: 'b' });
  });
});

describe('回滚之后才跑的一轮又改了同一处，也回滚了：两份里拿哪一份都行', () => {
  beforeEach(async () => {
    disk.put('a', 'a0');
    await disk.chat('t1', () => disk.files.write('a', 'a1').then(() => disk.files.write('b', 'b1')));
    await rollback('t1');
    await disk.chat('t2', () => disk.files.write('a', 'a2'));
    await rollback('t2');
  });

  it('撤了前一轮，再撤后一轮的写明先回滚前一轮；换过来之后，再换回去也一样', async () => {
    expect(await undoAsTold('t1')).toEqual(['撤销 t1']);
    const tree = { a: 'a1', b: 'b1' };
    expect(await disk.undoTurn('t2')).toEqual({ tree, ...blocked('t1', 'rollback') });
    expect(disk.reasons()).toEqual([
      '「t1」那一轮与要撤销的改过同一处，现在是它的那一份，要撤销的这一份没有丢，两份只能留一份。要换过来：先回滚「t1」那一轮的文件，再来撤销。这次什么都没动',
    ]);
    expect(await undoAsTold('t2')).toEqual(['回滚 t1', '撤销 t2']);
    expect(disk.tree()).toEqual({ a: 'a2' });
    expect(await undoAsTold('t1')).toEqual(['回滚 t2', '撤销 t1']);
    expect(disk.tree()).toEqual(tree);
  });

  it('从最晚回滚的撤起：前一轮的那一份之后又被改过，不动', async () => {
    expect(await undoAsTold('t2')).toEqual(['撤销 t2']);
    expect(await disk.undoTurn('t1')).toEqual({ tree: { a: 'a2', b: 'b1' }, errors: [], conflicts: ['a'] });
  });

  it('要先回滚的那一轮，它的那一份之后又被改过、回滚了也不动：不一直挡着', async () => {
    await undoAsTold('t1');
    disk.put('a', '手改的');
    rmSync(disk.at('b'));
    expect((await disk.rollbackTurn('t1')).conflicts).toEqual(['a', 'b']);
    expect(await disk.undoTurn('t2')).toEqual({ tree: { a: '手改的' }, errors: [], conflicts: ['a'] });
  });

  it('前一轮给目录改过名、后一轮在那个新名字上建过文件：来回换几次都认得', async () => {
    disk.put('d/x', 'x');
    const start = disk.tree();
    await disk.chat('t3', () => disk.files.move('d', 'k'));
    const [moved] = [disk.tree()];
    await rollback('t3');
    await disk.chat('t4', () => disk.files.write('k', '她写的'));
    const written = disk.tree();
    await rollback('t4');
    for (let round = 0; round < 2; round++) {
      expect(await undoAsTold('t3')).toEqual([...(round ? ['回滚 t4'] : []), '撤销 t3']);
      expect(disk.tree()).toEqual(moved);
      expect(await undoAsTold('t4')).toEqual(['回滚 t3', '撤销 t4']);
      expect(disk.tree()).toEqual(written);
    }
    await rollback('t4');
    expect(disk.tree()).toEqual(start);
  });

  it('前一轮有一处之后又被改过、没撤成，也算撤销过：照样要先回滚它', async () => {
    disk.put('b', '手改的');
    expect((await disk.undoTurn('t1')).conflicts).toEqual(['b']);
    expect(await disk.undoTurn('t2')).toEqual({ tree: { a: 'a1', b: '手改的' }, ...blocked('t1', 'rollback') });
  });

  it.each<[string, () => Promise<unknown>, () => Promise<unknown>]>([
    [
      '也改了别处，再后一轮只改那一处',
      () => disk.files.write('d/x', 'x2').then(() => write('b', 'b2')),
      () => write('b', 'b3'),
    ],
    ['给它的目录改了名，再后一轮在新名字下改它', () => disk.files.move('d', 'e'), () => write('e/x', 'x3')],
  ])('后一轮%s：都回滚了，前一轮撤销了，照写明的做，再后一轮撤得了；那之后时钟往回拨过也一样', async (_what, second, third) => {
    disk.put('d/x', 'x0');
    await disk.chat('t3', () => write('d/x', 'x1'));
    await rollback('t3');
    await disk.chat('t4', second);
    await disk.chat('t5', third);
    const done = disk.tree();
    await rollback('t5', 't4');
    vi.spyOn(Date, 'now').mockReturnValue(Date.now() - 3_600_000);
    await undoAsTold('t3');
    expect(await undoAsTold('t5')).toEqual(['回滚 t3', '撤销 t4', '撤销 t5']);
    expect(disk.tree()).toEqual(done);
  });

  it('前一轮的那一处之后又被一轮改过、撤销时一处都没动：不算撤销过，不要求先回滚它', async () => {
    disk.put('m', 'm0');
    await disk.chat('t3', () => write('m', 'm3'));
    await rollback('t3');
    await disk.chat('t4', () => write('m', 'm4'));
    await disk.chat('t5', () => write('m', 'm5'));
    await rollback('t5');
    expect(await disk.undoTurn('t3')).toEqual({ tree: { a: 'a0', m: 'm4' }, errors: [], conflicts: ['m'] });
    expect(await undoAsTold('t5')).toEqual(['撤销 t5']);
  });

  it('要先回滚的有几轮，从最晚撤销的回滚起', async () => {
    disk.put('m', 'm0');
    await disk.chat('t3', () => write('m', 'm3'));
    await disk.chat('t4', () => write('m', 'm4'));
    await rollback('t4', 't3');
    await disk.chat('t5', () => write('m', 'm5'));
    await rollback('t5');
    expect(await undoAsTold('t4')).toEqual(['撤销 t3', '撤销 t4']);
    expect(await undoAsTold('t5')).toEqual(['回滚 t4', '回滚 t3', '撤销 t5']);
  });

  it('中间一轮两处都改了，前后两轮各改一处：前后两轮不互相挡', async () => {
    await disk.chat('t3', () => write('m', 'm3'));
    await rollback('t3');
    await disk.chat('t4', () => write('m', 'm4').then(() => write('n', 'n4')));
    await rollback('t4');
    await disk.chat('t5', () => write('n', 'n5'));
    await rollback('t5');
    for (const turn of ['t3', 't5']) expect(await undoAsTold(turn)).toEqual([`撤销 ${turn}`]);
  });

  it('要先回滚的那一轮清理掉了：不看它', async () => {
    await undoAsTold('t1');
    await disk.storage.delete('data:/checkpoints/chat/t1');
    expect(await disk.undoTurn('t2')).toEqual({ tree: { a: 'a1', b: 'b1' }, errors: [], conflicts: ['a'] });
  });
});

it('隔着一轮改名、写法不同的，靠那一轮连着：之前回滚着的一轮撤销了，也要先回滚它', async () => {
  disk.put('d/x', 'x0');
  await disk.chat('t1', () => disk.files.move('d', 'e'));
  await disk.chat('t2', () => disk.files.write('e/x', 'x2'));
  await rollback('t2', 't1');
  await disk.chat('t3', () => disk.files.write('d/x', 'x3'));
  await rollback('t3');
  await undoAsTold('t2');
  await rollback('t1');
  expect(await disk.undoTurn('t3')).toMatchObject(blocked('t2', 'rollback'));
  expect(await undoAsTold('t3')).toEqual(['回滚 t2', '撤销 t3']);
  expect(disk.tree()).toEqual({ 'd/': null, 'd/x': 'x3' });
});

it('隔着一轮改名、那一轮此刻没有回滚着的，写法不同也认得是同一处', async () => {
  disk.put('d/x', 'x0');
  await disk.chat('t1', () => disk.files.move('d', 'e'));
  await disk.chat('t2', () => write('e/x', 'x2'));
  await rollback('t1');
  await disk.chat('t3', () => write('d/x', 'x3'));
  const done = disk.tree();
  await rollback('t3');
  await undoAsTold('t1');
  await rollback('t2');
  expect(await undoAsTold('t3')).toEqual(['撤销 t2', '回滚 t1', '撤销 t3']);
  expect(disk.tree()).toEqual(done);
});

it('撤销记录没存下的一轮不算回滚着：不挡别的', async () => {
  disk.put('a', 'a0');
  await disk.chat('t1', () => disk.files.write('a', 'a1'));
  await disk.chat('t2', () => disk.files.write('a', 'a2'));
  const dir = await disk.storage.resolveLocalPath('data:/checkpoints/chat/t2');
  mkdirSync(join(dir, 'undo'));
  chmodSync(dir, 0o555);
  expect((await disk.rollbackFrom('t1', 'code')).errors).toEqual(['']);
  chmodSync(dir, 0o755);
  expect(await disk.undoTurn('t1')).toEqual({ tree: { a: 'a1' }, ...none });
});

describe('撤销回滚到会话末尾', () => {
  /** 两轮改同一个文件，一起回滚；锁上它的目录撤一次再打开 */
  async function halfUndone(scope: 'code' | 'code-and-chat') {
    disk.put('d/x', 'x0');
    await disk.chat('t1', () => disk.files.write('d/x', 'x1'));
    await disk.chat('t2', () => disk.files.write('d/x', 'x2'));
    await disk.rollbackFrom('t1', scope);
    chmodSync(disk.at('d'), 0o555);
    const halted = await disk.undoFrom();
    chmodSync(disk.at('d'), 0o755);
    expect(halted).toEqual({ tree: { 'd/': null, 'd/x': 'x0' }, errors: ['d/x'], conflicts: [], again: true });
  }

  it.each(['code', 'code-and-chat'] as const)('一轮没做成就停在那里，修好之后再撤销，接着撤完（%s）', async scope => {
    await halfUndone(scope);
    expect(await disk.undoFrom()).toEqual({ tree: { 'd/': null, 'd/x': 'x2' }, ...none });
    expect((await disk.undoFrom()).errors).toEqual(['']);
    expect(disk.said()).toEqual(['t1', 't2']);
  });

  it('一轮的清单写不进，也停在那里：好了再撤销，接着撤完', async () => {
    disk.put('a', 'a0');
    await disk.chat('t1', () => write('a', 'a1'));
    await disk.chat('t2', () => write('a', 'a2'));
    await disk.rollbackFrom('t1', 'code');
    const dir = await disk.storage.resolveLocalPath('data:/checkpoints/chat/t1');
    chmodSync(dir, 0o555);
    const halted = await disk.undoFrom();
    chmodSync(dir, 0o755);
    expect(halted).toEqual({ tree: { a: 'a1' }, errors: [''], conflicts: [], again: true });
    expect((await disk.undoFrom()).tree).toEqual({ a: 'a2' });
  });

  it('对话放回来了、文件停在半路，又聊了一轮再接着撤：对话不再动，文件撤完', async () => {
    await halfUndone('code-and-chat');
    await disk.chat('t3', async () => {});
    expect(await disk.undoFrom()).toEqual({ tree: { 'd/': null, 'd/x': 'x2' }, ...none });
    expect(disk.said()).toEqual(['t1', 't2', 't3']);
  });

  it('回滚之后又聊过的，什么都不动；把那一轮连对话一起回滚掉，就撤得了', async () => {
    await disk.chat('t1', () => disk.files.write('a', 'a1'));
    await disk.chat('t2', () => disk.files.write('b', 'b2'));
    const done = disk.tree();
    await disk.rollbackFrom('t2', 'code-and-chat');
    await disk.chat('t3', () => disk.files.write('b', 'b3'));
    expect(await disk.undoFrom()).toEqual({ tree: { a: 'a1', b: 'b3' }, errors: [''], conflicts: [], again: true });
    expect(disk.said()).toEqual(['t1', 't3']);
    await disk.svc.rollback('chat', 't3', 'code-and-chat', disk.credential);
    expect(await disk.undoFrom()).toEqual({ tree: done, ...none });
    expect(disk.said()).toEqual(['t1', 't2']);
  });

  it('有一轮之后又被改过的不算没做成，别的照撤', async () => {
    await disk.chat('t1', () => disk.files.write('a', 'a1'));
    await disk.chat('t2', () => disk.files.write('b', 'b2'));
    await disk.rollbackFrom('t1', 'code');
    disk.put('a', '手改的');
    expect(await disk.undoFrom()).toEqual({ tree: { a: '手改的', b: 'b2' }, errors: [], conflicts: ['a'] });
    expect((await disk.undoFrom()).errors).toEqual(['']);
  });

  it('这一段之前的一轮后来也回滚了，与这一段里的改过同一处：对话与文件都不动，写明先撤它；撤了它就能撤', async () => {
    disk.put('a', 'a0');
    await disk.chat('t1', () => disk.files.write('a', 'a1'));
    await disk.chat('t2', () => disk.files.write('b', 'b2'));
    await disk.chat('t3', () => disk.files.write('a', 'a3'));
    const done = disk.tree();
    await disk.rollbackFrom('t2', 'code-and-chat');
    await rollback('t1');
    expect(await disk.undoFrom()).toEqual({ tree: { a: 'a0' }, ...blocked('t1', 'undo'), again: true });
    expect(disk.said()).toEqual(['t1']);
    await undoAsTold('t1');
    expect(await disk.undoFrom()).toEqual({ tree: done, ...none });
    expect(disk.said()).toEqual(['t1', 't2', 't3']);
  });

  it('逐轮撤销过其中几轮的，接着撤剩下的', async () => {
    disk.put('a', 'a0');
    for (const n of [1, 2, 3]) await disk.chat(`t${n}`, () => disk.files.write('a', `a${n}`));
    await disk.rollbackFrom('t1', 'code');
    await undoAsTold('t1');
    expect(await disk.undoFrom()).toEqual({ tree: { a: 'a3' }, ...none });
  });
});
