import { describe, expect, it } from 'vitest';
import type { CheckpointState } from '../../packages/api-checkpoint/src/index.js';
import { toSource } from '../../packages/schema-i18n/src/index.js';
import type { Message } from '../../packages/schema-message/src/index.js';
import { CREDENTIAL, makeCheckpointService } from '../fixtures/checkpoint-disk.js';
import { readEntriesOf } from '../fixtures/memory-entries.js';

// ════════════════════════════════════════════════════════════
// 会话状态（checkpoint:state 的贡献）随对话回滚：每轮开始与结束时各读一遍。范围回滚写回目标回合开始时的值，撤销时写回回滚之前的；
// 只回滚一轮时，这一轮改过、之后没再变的写回这一轮开始时的值，从消息算出来的总是写回。写回在删消息之前，写不回就不删。
// ════════════════════════════════════════════════════════════

/** 一份会话状态：值在 values 里按会话放，写回记进 log */
function stateOf(id: string, log: string[], extra: Partial<CheckpointState> = {}) {
  const values = new Map<string, unknown>();
  const spec: CheckpointState = {
    id,
    read: sessionId => values.get(sessionId),
    write: (sessionId, value) => {
      log.push(`${id} 写回 ${JSON.stringify(value)}`);
      if (value === undefined) values.delete(sessionId);
      else values.set(sessionId, value);
    },
    ...extra,
  };
  return { handle: { key: `plugin/${id}`, spec }, values };
}

function world(...specs: Array<Partial<CheckpointState> & { id: string }>) {
  const log: string[] = [];
  const made = specs.map(({ id, ...extra }) => stateOf(id, log, extra));
  const handles = made.map(m => m.handle);
  const env = makeCheckpointService({ states: handles });
  const messages: Message[] = [];
  env.svc.setDeps({
    memory: {
      use: {
        getFullHistory: async () => structuredClone(messages),
        readEntries: readEntriesOf(messages),
        getMessagesBySessionRange: async (_s: string, from: number, to: number) =>
          messages.filter(m => m.timestamp! >= from && m.timestamp! <= to),
        deleteMessagesByTimestamps: async (_s: string, timestamps: number[]) => {
          log.push(`删 ${timestamps.join(' ')}`);
          const left = messages.filter(m => !timestamps.includes(m.timestamp!));
          const deleted = messages.length - left.length;
          messages.splice(0, messages.length, ...left);
          return deleted;
        },
        saveMessage: async (_s: string, message: Message) => {
          log.push(`放回 ${message.timestamp}`);
          messages.push(message);
          messages.sort((a, b) => a.timestamp! - b.timestamp!);
        },
      },
    } as never,
    emitMessagesDeleted() {},
    emitMessagesInserted() {},
    emitHistoryChanged() {},
    emitChanged() {},
  });
  /** 第 n 轮：发一条，途中 body 改状态 */
  async function turn(n: number, body: () => void | Promise<void> = () => {}) {
    messages.push({ role: 'user', content: `第 ${n} 轮`, timestamp: n * 10, metadata: { turnId: `t${n}` } });
    await env.svc.runTurn(
      `t${n}`,
      's',
      async () => body(),
      () => [n * 10],
    );
  }
  async function rewindRange(turnId: string) {
    const { complete, revision } = await env.svc.previewRange('s', turnId, 'chat');
    expect(complete).toBe(true);
    log.length = 0;
    return env.svc.rollbackRange('s', turnId, 'chat', revision, CREDENTIAL);
  }
  /** 下一次回滚动手之后、读这一轮记下的状态时，各项都停用；交回的函数再启用它们 */
  function stopMidway(then = () => {}) {
    const stopped: typeof handles = [];
    const { readFile } = env.storage;
    env.storage.readFile = async (uri, encoding) => {
      if (uri.endsWith('/states.json')) {
        stopped.push(...handles.splice(0));
        then();
      }
      return readFile(uri, encoding);
    };
    return () => void handles.push(...stopped);
  }
  return { ...env, log, handles, messages, states: made.map(m => m.values), turn, rewindRange, stopMidway };
}

describe('范围回滚', () => {
  it('删消息之前把各项写回目标回合开始时的值（那时没有的写回没有），撤销时写回回滚之前的值', async () => {
    const { states, turn, rewindRange, log, svc, messages } = world({ id: 'todo' }, { id: 'skills' });
    const [todo, skills] = states;
    await turn(1, () => void todo.set('s', ['甲']));
    await turn(2, () => void todo.set('s', ['乙']));
    await turn(3, () => void skills.set('s', ['x']));

    const result = await rewindRange('t2');
    expect(result).toMatchObject({ ok: true, deletedMessages: 2 });
    expect(log).toEqual(['todo 写回 ["甲"]', 'skills 写回 undefined', '删 20 30']);
    expect([todo.get('s'), skills.get('s')]).toEqual([['甲'], undefined]);

    log.length = 0;
    expect((await svc.undoRange('s', result.rangeId!, CREDENTIAL)).ok).toBe(true);
    expect(log).toEqual(['放回 20', '放回 30', 'todo 写回 ["乙"]', 'skills 写回 ["x"]']);
    expect(messages).toHaveLength(3);
  });

  it('有一项写不回：报错、不删消息，恢复记录照样交回，撤销写回已经改了的', async () => {
    const { states, turn, rewindRange, messages, svc } = world(
      { id: 'todo' },
      {
        id: 'summary',
        write: (_s, value) => {
          if (value === undefined) throw new Error('存不下');
        },
      },
    );
    const [todo] = states;
    await turn(1, () => void todo.set('s', ['甲']));
    await turn(2, () => void todo.set('s', ['乙']));

    const result = await rewindRange('t2');
    expect(result).toMatchObject({ ok: false, deletedMessages: 0, rangeId: expect.any(String) });
    expect(toSource(result.errors)).toEqual([{ path: '', reason: '这个会话的摘要、待办这类状态没能写回：存不下' }]);
    expect(messages).toHaveLength(2);
    expect(todo.get('s')).toEqual(['甲']);

    await svc.undoRange('s', result.rangeId!, CREDENTIAL);
    expect(todo.get('s')).toEqual(['乙']);
  });

  it('动手之后有一项停用了：报错、不删消息；启用之后撤销，它还是回滚之前的值', async () => {
    const { states, turn, rewindRange, stopMidway, messages, svc } = world({ id: 'todo' });
    await turn(1, () => void states[0].set('s', ['甲']));
    await turn(2, () => void states[0].set('s', ['乙']));
    const enable = stopMidway();
    const result = await rewindRange('t2');
    expect(result).toMatchObject({ ok: false, deletedMessages: 0 });
    enable();
    expect((await svc.undoRange('s', result.rangeId!, CREDENTIAL)).ok).toBe(true);
    expect([states[0].get('s'), messages.length]).toEqual([['乙'], 2]);
  });

  it('回滚时有一项停用着：不碰它；启用之后撤销也不碰，那时没有值的照样写回没有', async () => {
    const { states, turn, rewindRange, handles, svc } = world({ id: 'todo' }, { id: 'skills' });
    const [todo, skills] = states;
    await turn(1, () => void skills.set('s', ['x']));
    await turn(2, () => {
      todo.set('s', ['乙']);
      skills.delete('s');
    });
    const [off] = handles.splice(0, 1);

    const result = await rewindRange('t2');
    expect([result.ok, todo.get('s'), skills.get('s')]).toEqual([true, ['乙'], ['x']]);
    handles.push(off);
    expect((await svc.undoRange('s', result.rangeId!, CREDENTIAL)).ok).toBe(true);
    expect([todo.get('s'), skills.get('s')]).toEqual([['乙'], undefined]);
  });

  it('只回代码的不碰会话状态；回合开始时有一项读不出的告警，之后不能从它范围回滚对话，代码照常能回', async () => {
    let broken = true;
    const { states, turn, svc, log, warns } = world({
      id: 'todo',
      read: () => {
        if (broken) throw new Error('读不出');
        return '值';
      },
    });
    await turn(1);
    broken = false;
    await turn(2, () => void states[0].set('s', 1));

    expect(warns).toEqual(['checkpoint 读不出会话状态 s: 读不出']);
    expect((await svc.previewRange('s', 't1', 'chat')).complete).toBe(false);
    expect((await svc.previewRange('s', 't2', 'chat')).complete).toBe(true);
    expect((await svc.previewRange('s', 't1', 'code')).complete).toBe(true);
    const { revision } = await svc.previewRange('s', 't2', 'code');
    const result = await svc.rollbackRange('s', 't2', 'code', revision, CREDENTIAL);
    expect(result.ok).toBe(true);
    await svc.undoRange('s', result.rangeId!, CREDENTIAL);
    expect(log).toEqual([]);

    // 没记下状态的一轮，只回滚它时照样删消息
    expect(await svc.rollback('s', 't1', 'chat')).toMatchObject({ ok: true, deletedMessages: 1 });
    expect(log).toEqual(['删 10']);
  });

  it('目标回合的输入不带回合 id、后面的消息带别的回合的：照目标回合的起点删、写回它开始时的值', async () => {
    const { states, turn, rewindRange, log, messages } = world({ id: 'todo' });
    states[0].set('s', 1);
    await turn(1, () => void states[0].set('s', 2));
    await turn(2, () => void states[0].set('s', 3));
    delete messages[0].metadata;

    expect(await rewindRange('t1')).toMatchObject({ ok: true, deletedMessages: 2 });
    expect(log).toEqual(['todo 写回 1', '删 10 20']);
  });

  it('回滚时不在了的贡献方跳过，那一轮时还没有的写回没有', async () => {
    const { turn, rewindRange, log, handles, states } = world({ id: 'gone' });
    states[0].set('s', 1);
    await turn(1);
    const late = stateOf('late', log);
    late.values.set('s', 2);
    handles.splice(0, 1, late.handle);

    expect((await rewindRange('t1')).ok).toBe(true);
    expect(log).toEqual(['late 写回 undefined', '删 10']);
  });
});

describe('只回滚一轮', () => {
  it('这一轮改过、之后没再变的写回；之后又变过的、这一轮没动的不碰；从消息算出来的总是写回', async () => {
    const { states, turn, svc, log } = world(
      { id: 'changed' },
      { id: 'later' },
      { id: 'untouched' },
      { id: 'summary', derived: true },
    );
    const [changed, later, untouched, summary] = states;
    for (const values of states) values.set('s', 0);
    await turn(1, () => {
      changed.set('s', 1);
      later.set('s', 1);
    });
    await turn(2, () => void later.set('s', 2));
    untouched.set('s', 3);
    summary.set('s', 4);

    log.length = 0;
    expect((await svc.rollback('s', 't1', 'chat')).ok).toBe(true);
    expect(log).toEqual(['changed 写回 0', 'summary 写回 0', '删 10']);
  });

  it('检查点途中停下、之后又叫过工具：那之后变了的不写回、报一条；从消息算出来的照样写回，不另报', async () => {
    const { states, turn, svc, messages, log } = world({ id: 'todo' }, { id: 'summary', derived: true });
    const [todo, summary] = states;
    const cut = (n: number, after: () => void) =>
      turn(n, async () => {
        await svc.flushAll();
        const toolCalls = [{ id: 'c', type: 'function' as const, function: { name: 'x', arguments: '{}' } }];
        const metadata = { turnId: `t${n}` };
        messages.push({ role: 'assistant', content: '', toolCalls, timestamp: Date.now(), metadata });
        after();
      });
    await cut(1, () => void summary.set('s', 1));
    log.length = 0;
    expect(await svc.rollback('s', 't1', 'chat')).toMatchObject({ ok: true, deletedMessages: 2 });
    expect(log).toEqual(['summary 写回 undefined', expect.stringMatching(/^删 10 /)]);

    await cut(2, () => void todo.set('s', 1));
    const { errors, deletedMessages } = await svc.rollback('s', 't2', 'chat');
    expect(toSource(errors)).toEqual([{ path: '', reason: expect.stringContaining('没有记下，没有写回') }]);
    expect([todo.get('s'), deletedMessages]).toEqual([1, 2]);
  });

  it('动手之后有一项停用了，再读已经没有值：报错、不删消息，不当成之后又变过的跳过', async () => {
    const { states, turn, svc, stopMidway, messages, log } = world({ id: 'todo' });
    await turn(1, () => void states[0].set('s', ['甲']));
    stopMidway(() => states[0].clear());
    const { errors } = await svc.rollback('s', 't1', 'chat');
    expect(toSource(errors)).toEqual([
      { path: '', reason: expect.stringContaining('这类状态没能写回：交这项状态的插件停用了') },
    ]);
    expect([messages.length, log]).toEqual([1, []]);
  });

  it('写不回时不删消息', async () => {
    const { turn, svc, messages } = world({
      id: 'summary',
      derived: true,
      write: () => Promise.reject(new Error('存不下')),
    });
    await turn(1);
    const result = await svc.rollback('s', 't1', 'chat');
    expect(result.ok).toBe(false);
    expect(messages).toHaveLength(1);
  });
});
