import { afterEach, describe, expect, it, vi } from 'vitest';
import { t } from '../../packages/plugin-checkpoint/src/texts.js';
import type { Message } from '../../packages/schema-message/src/index.js';
import { CREDENTIAL, makeCheckpointService, CHECKPOINT_ROOT as ROOT } from '../fixtures/checkpoint-disk.js';
import { readEntriesOf } from '../fixtures/memory-entries.js';

// ════════════════════════════════════════════════════════════
// 每个会话只留最近 keepTurns 轮：每次提交回合后（GC 在提交后异步跑），这个会话超出的最旧回合连同它的备份一起删掉，
// 留下的回合照常回滚。正在回滚、撤销的那一轮不删；正在删的时候来的回滚、撤销与新一轮等删完，淘汰与清空都是。
// ════════════════════════════════════════════════════════════

afterEach(() => {
  vi.useRealTimers();
});

describe('checkpoint 按会话保留的回合数', () => {
  it('上限 3、提交 5 轮：只剩最新 3 轮，更早两轮的清单与备份都删掉，回滚最新一轮照常', async () => {
    vi.useFakeTimers({ toFake: ['Date'] });
    const { svc, disk, files } = makeCheckpointService({ keepTurns: 3 });
    disk.set('/w/a.txt', 'v0');
    for (let i = 1; i <= 5; i++) {
      vi.setSystemTime(i * 1000);
      await svc.runTurn(`t${i}`, 's', async () => {
        await files.writeFile('/w/a.txt', `v${i}`);
      });
    }
    vi.useRealTimers(); // GC 异步执行完毕再看，等待用真时钟

    const prefix = `${ROOT}/s/`;
    const turnsOnDisk = () => [
      ...new Set([...disk.keys()].filter(k => k.startsWith(prefix)).map(k => k.slice(prefix.length).split('/')[0])),
    ];
    await vi.waitFor(() => expect(turnsOnDisk().sort()).toEqual(['t3', 't4', 't5']));
    expect((await svc.turns('s')).map(turn => turn.turnId)).toEqual(['t5', 't4', 't3']);

    const result = await svc.rollback('s', 't5', 'code', CREDENTIAL);
    expect(result).toMatchObject({ ok: true, restored: ['/w/a.txt'], errors: [] });
    expect(disk.get('/w/a.txt')).toBe('v4');
  });

  it('同一会话的两次清理撞在一起：后删的那次回合已不在，不记告警', async () => {
    vi.useFakeTimers({ toFake: ['Date'] });
    const { svc, disk, storage, files, warns } = makeCheckpointService({ keepTurns: 1 });
    // 别的清理先删掉了同一个回合：这次删时它已不在
    const remove = storage.delete;
    storage.delete = async (uri: string) => {
      await remove(uri);
      await remove(uri);
    };
    for (let i = 1; i <= 2; i++) {
      vi.setSystemTime(i * 1000);
      await svc.runTurn(`t${i}`, 's', async () => {
        await files.writeFile('/w/a.txt', `v${i}`);
      });
    }
    vi.useRealTimers();

    await vi.waitFor(() => expect(disk.has(`${ROOT}/s/t1/manifest.json`)).toBe(false));
    await new Promise(resolve => setTimeout(resolve, 0)); // 清理剩下的都是微任务，等它们执行完毕
    expect(warns).toEqual([]);
  });
});

it('范围回滚的撤销记录里有删掉的对话：它靠的回合清掉了就一并删掉，还在的留着', async () => {
  const { svc, disk, files, warns } = makeCheckpointService({ keepTurns: 1 });
  const uri = (name: string) => `${ROOT}/s/range-undo-${name}.json`;
  for (const id of ['t1', 't2']) {
    // 按开始的时刻排新旧：晚一毫秒以上
    await new Promise(resolve => setTimeout(resolve, 2));
    disk.set(uri(id), JSON.stringify({ turnIds: [id] }));
    await svc.runTurn(id, 's', async () => void (await files.writeFile('/w/a.txt', id)));
  }
  await vi.waitFor(() => expect([uri('t1'), uri('t2')].map(key => disk.has(key))).toEqual([false, true]));
  expect(warns).toEqual([]);
});

describe('检查点的目录正好在回滚、撤销途中要删，或正在删', () => {
  type Service = ReturnType<typeof makeCheckpointService>['svc'];

  /** 只留一轮；t1 改过 a 与 b、说过一条，已经提交 */
  async function oneTurn() {
    const made = makeCheckpointService({ keepTurns: 1 });
    const { svc, disk, files } = made;
    const said = { role: 'user', content: '', timestamp: 1, metadata: { turnId: 't1' } } as Message;
    svc.setDeps({
      memory: { use: { readEntries: readEntriesOf([said]), getFullHistory: async () => [said] } } as never,
      emitMessagesDeleted() {},
      emitMessagesInserted() {},
      emitHistoryChanged() {},
      emitChanged() {},
    });
    const both = () => [disk.get('/w/a.txt'), disk.get('/w/b.txt')];
    disk.set('/w/a.txt', 'a0');
    disk.set('/w/b.txt', 'b0');
    await svc.runTurn(
      't1',
      's',
      async () => {
        await files.writeFile('/w/a.txt', 'a1');
        await files.writeFile('/w/b.txt', 'b1');
      },
      () => [1],
    );
    return { ...made, both };
  }
  /** 新的一轮 id，连提交之后的回收一起跑完 */
  const another = async ({ svc, files }: Awaited<ReturnType<typeof oneTurn>>, id: string) => {
    // 按开始的时刻排新旧：晚一毫秒以上
    await new Promise(resolve => setTimeout(resolve, 2));
    await svc.runTurn(id, 's', async () => void (await files.writeFile('/w/c.txt', id)));
    await new Promise(resolve => setTimeout(resolve, 0));
  };

  const undoing = (svc: Service) => svc.undoRollback('s', 't1', CREDENTIAL);
  /** 名字，动手之前两个文件的样子，先做好铺垫、交回动手的那一下，做成之后的样子 */
  const cases: Array<[string, string[], (svc: Service) => Promise<(svc: Service) => Promise<unknown>>, string[]]> = [
    ['回滚一轮', ['a1', 'b1'], async () => svc => svc.rollback('s', 't1', 'code', CREDENTIAL), ['a0', 'b0']],
    [
      '撤销一轮的回滚',
      ['a0', 'b0'],
      svc => svc.rollback('s', 't1', 'code', CREDENTIAL).then(() => undoing),
      ['a1', 'b1'],
    ],
    [
      '回滚到会话末尾',
      ['a1', 'b1'],
      async svc => {
        const { revision } = await svc.previewRange('s', 't1', 'code');
        return () => svc.rollbackRange('s', 't1', 'code', revision, CREDENTIAL);
      },
      ['a0', 'b0'],
    ],
    [
      '撤销回滚到会话末尾',
      ['a0', 'b0'],
      async svc => {
        const { revision } = await svc.previewRange('s', 't1', 'code');
        const { rangeId } = await svc.rollbackRange('s', 't1', 'code', revision, CREDENTIAL);
        return () => svc.undoRange('s', rangeId!, CREDENTIAL);
      },
      ['a1', 'b1'],
    ],
  ];

  it.each(cases)('%s途中新的一轮提交，这一轮超出了保留的回合数：做完再删', async (_name, _before, ready, after) => {
    const made = await oneTurn();
    const { svc, disk, files, both } = made;
    const act = await ready(svc);
    const write = files.writeFile;
    files.writeFile = async (path, data) => {
      files.writeFile = write;
      const done = await write(path, data);
      await another(made, 't2');
      return done;
    };
    expect(await act(svc)).toMatchObject({ ok: true, errors: [] });
    expect(both()).toEqual(after);
    // 回滚过的撤得回
    if (after[0] === 'a0') expect(await undoing(svc)).toMatchObject({ ok: true, errors: [] });
    expect(both()).toEqual(['a1', 'b1']);
    await another(made, 't3');
    expect((await svc.turns('s')).map(({ turnId }) => turnId)).toEqual(['t3']);
    expect([...disk.keys()].filter(key => key.startsWith(`${ROOT}/s/t1`))).toEqual([]);
  });

  // 一轮的与范围的：一样在做时另一样来
  it.each([
    ['回滚一轮', '回滚到会话末尾', cases[0], cases[2]],
    ['回滚到会话末尾', '回滚一轮', cases[2], cases[0]],
    ['撤销回滚到会话末尾', '撤销一轮的回滚', cases[3], undoing],
    ['撤销一轮的回滚', '撤销回滚到会话末尾', undoing, cases[3]],
  ] as const)('%s途中来%s：后到的回错误，什么都不动', async (_first, _second, running, later) => {
    const { svc, files, both } = await oneTurn();
    const act = typeof running === 'function' ? running : await running[2](svc);
    const late = typeof later === 'function' ? later : await later[2](svc);
    const after = both()[0] === 'a0' ? ['a1', 'b1'] : ['a0', 'b0'];
    const write = files.writeFile;
    let refused: unknown;
    files.writeFile = async (path, data) => {
      files.writeFile = write;
      const done = await write(path, data);
      refused = await late(svc);
      return done;
    };
    expect(await act(svc)).toMatchObject({ ok: true, errors: [] });
    expect(refused).toMatchObject({ ok: false, restored: [], errors: [{ path: '', reason: t('rewinding') }] });
    expect(both()).toEqual(after);
  });

  it('回滚一轮途中来回滚另一轮：后到的回错误，什么都不动', async () => {
    const { svc, disk, files } = await oneTurn();
    await svc.runTurn('t2', 's', async () => void (await files.writeFile('/w/c.txt', 'c')));
    const write = files.writeFile;
    let refused: unknown;
    files.writeFile = async (path, data) => {
      files.writeFile = write;
      refused = await svc.rollback('s', 't2', 'code', CREDENTIAL);
      return write(path, data);
    };
    expect(await svc.rollback('s', 't1', 'code', CREDENTIAL)).toMatchObject({ ok: true, errors: [] });
    expect(refused).toMatchObject({ ok: false, errors: [{ path: '', reason: t('rewinding') }] });
    expect(disk.get('/w/c.txt')).toBe('c');
  });

  it('一个会话回滚到末尾途中，名字以它开头的另一个会话也回滚：互不挡着', async () => {
    const { svc, disk, files, both } = await oneTurn();
    disk.set('/w/other.txt', 'o0');
    await svc.runTurn('t1', 's2', async () => void (await files.writeFile('/w/other.txt', 'o1')));
    const act = await cases[2][2](svc);
    const write = files.writeFile;
    let other: unknown;
    files.writeFile = async (path, data) => {
      files.writeFile = write;
      const done = await write(path, data);
      other = await svc.rollback('s2', 't1', 'code', CREDENTIAL);
      return done;
    };
    expect(await act(svc)).toMatchObject({ ok: true, errors: [] });
    expect(other).toMatchObject({ ok: true, errors: [] });
    expect([...both(), disk.get('/w/other.txt')]).toEqual(['a0', 'b0', 'o0']);
  });

  it.each(cases)('这一轮的备份正在淘汰时来%s：等删完，检查点不在了就什么都不动', async (_name, before, ready) => {
    const made = await oneTurn();
    const { svc, storage, both } = made;
    const act = await ready(svc);
    const remove = storage.delete;
    let done: Promise<unknown> | undefined;
    storage.delete = async uri => {
      storage.delete = remove;
      done = act(svc);
      // 不等的话，做在删之前
      await Promise.race([done, new Promise(resolve => setTimeout(resolve, 20))]);
      return remove(uri);
    };
    await another(made, 't2');
    await vi.waitFor(() => expect(done).toBeDefined());
    expect(await done).toMatchObject({ ok: false, restored: [], deleted: [] });
    expect(both()).toEqual(before);
  });

  const clears: Array<[string, (svc: Service) => Promise<number>]> = [
    ['清空这个会话的检查点', svc => svc.clearSession('s')],
    ['清空全部检查点', svc => svc.clearAll()],
  ];

  it.each(
    clears.flatMap(([name, clear]) => cases.map(([rewind, , ...act]) => [rewind, name, clear, ...act] as const)),
  )('%s途中%s：做完再删', async (_rewind, _name, clear, ready, after) => {
    const { svc, disk, files, both } = await oneTurn();
    const act = await ready(svc);
    const write = files.writeFile;
    let cleared: Promise<number> | undefined;
    files.writeFile = async (path, data) => {
      files.writeFile = write;
      const done = await write(path, data);
      cleared = clear(svc);
      // 不等的话，删在写第二个文件之前
      await Promise.race([cleared, new Promise(resolve => setTimeout(resolve, 20))]);
      return done;
    };
    expect(await act(svc)).toMatchObject({ ok: true, errors: [] });
    expect(both()).toEqual(after);
    expect(await cleared).toBe(1);
    expect([...disk.keys()].filter(key => key.startsWith(ROOT))).toEqual([]);
  });

  it.each(clears)('正在删超出的旧回合时来%s：等删完再删，删得干净，不报错', async (_name, clear) => {
    const made = await oneTurn();
    const { svc, disk, storage } = made;
    const remove = storage.delete;
    let cleared: Promise<number> | undefined;
    // 真的存储删目录先一级级列、再删：列到的没了就抛不存在
    storage.delete = async uri => {
      const inside = () => [...disk.keys()].filter(key => key.startsWith(`${uri}/`));
      const listed = inside();
      cleared ??= clear(svc);
      await new Promise(resolve => setTimeout(resolve, 5));
      if (inside().length < listed.length) throw Object.assign(new Error(`ENOENT: ${uri}`), { code: 'ENOENT' });
      return remove(uri);
    };
    await another(made, 't2');
    await vi.waitFor(() => expect(cleared).toBeDefined());
    await cleared;
    expect([...disk.keys()].filter(key => key.startsWith(ROOT))).toEqual([]);
  });

  it('清空全部途中另一个会话先被删掉了：照样清完，不报错', async () => {
    const { svc, disk, storage, files } = await oneTurn();
    await svc.runTurn('t1', 's2', async () => void (await files.writeFile('/w/other.txt', 'o1')));
    const remove = storage.delete;
    storage.delete = async uri => {
      storage.delete = remove;
      await svc.clearSession('s2');
      return remove(uri);
    };
    expect(await svc.clearAll()).toBe(2);
    expect([...disk.keys()].filter(key => key.startsWith(ROOT))).toEqual([]);
  });

  it('同一个会话清空两次，先一次做完、后一次还在删时开始了新的一轮：等后一次也删完', async () => {
    const { svc, disk, storage, files } = await oneTurn();
    const remove = storage.delete;
    let end = () => {};
    const gate = new Promise<void>(resolve => {
      end = resolve;
    });
    let calls = 0;
    storage.delete = async uri => {
      if (++calls === 2) await gate;
      return remove(uri);
    };
    const second = [svc.clearSession('s'), svc.clearSession('s')];
    await second[0];
    const turn = svc.runTurn('t2', 's', async () => void (await files.writeFile('/w/a.txt', 'a2')));
    // 不等的话，备份写在后一次删之前
    await Promise.race([turn, new Promise(resolve => setTimeout(resolve, 20))]);
    end();
    await Promise.all([turn, second[1]]);
    expect(await svc.rollback('s', 't2', 'code', CREDENTIAL)).toMatchObject({ ok: true, restored: ['/w/a.txt'] });
    expect(disk.get('/w/a.txt')).toBe('a1');
  });

  it.each(clears)('%s途中开始了新的一轮：等删完再记，回滚得回去', async (_name, clear) => {
    const { svc, disk, storage, files } = await oneTurn();
    const remove = storage.delete;
    let turn: Promise<void> | undefined;
    storage.delete = async uri => {
      storage.delete = remove;
      turn = svc.runTurn('t2', 's', async () => void (await files.writeFile('/w/a.txt', 'a2')));
      // 不等的话，备份写在删之前
      await Promise.race([turn, new Promise(resolve => setTimeout(resolve, 20))]);
      return remove(uri);
    };
    await clear(svc);
    await turn;
    expect(await svc.rollback('s', 't2', 'code', CREDENTIAL)).toMatchObject({ ok: true, restored: ['/w/a.txt'] });
    expect(disk.get('/w/a.txt')).toBe('a1');
  });
});
