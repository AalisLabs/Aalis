import { describe, expect, it, vi } from 'vitest';
import { t } from '../../packages/plugin-checkpoint/src/texts.js';
import { toSource } from '../../packages/schema-i18n/src/index.js';
import type { Message } from '../../packages/schema-message/src/index.js';
import { CREDENTIAL, makeCheckpointService, CHECKPOINT_ROOT as ROOT } from '../fixtures/checkpoint-disk.js';
import { readEntriesOf } from '../fixtures/memory-entries.js';
import { deferred } from '../helpers/deferred.js';

// ════════════════════════════════════════════════════════════
// 回滚的三种范围与撤销：回滚文件时，这一轮之后又被改过的路径（不分是谁改的）不动、列进 conflicts，判法是回合结束时记下的样子；
// 只回对话不碰文件；回滚文件的改动记成一份撤销记录，可以撤销一次，撤销按同一规则；回滚过、没撤销的一轮不能再回滚文件；同一轮的
// 回滚与撤销同一时刻只跑一个。
// ════════════════════════════════════════════════════════════

/** 注入记忆替身：存着 stored 这几条，删的时间戳记进 deleted；两个事件记进 emitted */
function withMemory(svc: ReturnType<typeof makeCheckpointService>['svc'], stored: Message[] = []) {
  const deleted: number[][] = [];
  const emitted: string[] = [];
  svc.setDeps({
    memory: {
      use: {
        readEntries: readEntriesOf(stored),
        getMessagesBySessionRange: async (_s: string, from: number, to: number) =>
          stored.filter(m => (m.timestamp as number) >= from && (m.timestamp as number) <= to),
        deleteMessagesByTimestamps: async (_s: string, timestamps: number[]) => {
          deleted.push(timestamps);
          return timestamps.length;
        },
      },
    } as never,
    emitMessagesDeleted: sessionId => void emitted.push(`messages-deleted ${sessionId}`),
    emitMessagesInserted: () => {},
    emitHistoryChanged: sessionId => void emitted.push(`history ${sessionId}`),
    emitChanged: () => {},
  });
  return { deleted, emitted };
}

/** 跑一轮：body 在这一轮里经本机文件视图改文件 */
async function turn(
  svc: ReturnType<typeof makeCheckpointService>['svc'],
  sessionId: string,
  turnId: string,
  body: () => Promise<unknown>,
) {
  await svc.runTurn(turnId, sessionId, async () => {
    await body();
  });
}

describe('checkpoint 回滚：之后又被改过的不动', () => {
  it.each(['session', 'all', 'manifest'] as const)('范围撤销仅从磁盘读取，清理 %s 后旧记录不可再用', async scope => {
    const { svc, disk } = makeCheckpointService();
    const messages: Message[] = [{ role: 'user', content: 'first', timestamp: 10, metadata: { turnId: 't1' } }];
    svc.setDeps({
      memory: {
        use: {
          getFullHistory: async () => [...messages],
          readEntries: readEntriesOf(messages),
          deleteMessagesByTimestamps: async () => {
            messages.splice(0);
            return 1;
          },
          saveMessage: async (_s: string, m: Message) => {
            messages.push(m);
          },
        },
      } as never,
      emitMessagesDeleted: () => {},
      emitMessagesInserted: () => {},
      emitHistoryChanged: () => {},
      emitChanged: () => {},
    });
    await svc.runTurn(
      't1',
      's',
      async () => {},
      () => [10],
    );
    const preview = await svc.previewRange('s', 't1', 'chat');
    const result = await svc.rollbackRange('s', 't1', 'chat', preview.revision);
    expect(result.ok).toBe(true);
    if (scope === 'session') await svc.clearSession('s');
    else if (scope === 'all') await svc.clearAll();
    else expect(disk.delete(`${ROOT}/s/t1/manifest.json`)).toBe(true);
    expect((await svc.undoRange('s', result.rangeId!)).ok).toBe(false);
    expect(messages).toEqual([]);
  });

  it('GC 淘汰所依赖的回合后旧范围撤销不可再用', async () => {
    const { svc } = makeCheckpointService({ keepTurns: 1 });
    const messages: Message[] = [{ role: 'user', content: 'first', timestamp: 10, metadata: { turnId: 't1' } }];
    svc.setDeps({
      memory: {
        use: {
          getFullHistory: async () => [...messages],
          readEntries: readEntriesOf(messages),
          deleteMessagesByTimestamps: async () => {
            messages.splice(0);
            return 1;
          },
          saveMessage: async (_s: string, m: Message) => {
            messages.push(m);
          },
        },
      } as never,
      emitMessagesDeleted: () => {},
      emitMessagesInserted: () => {},
      emitHistoryChanged: () => {},
      emitChanged: () => {},
    });
    await svc.runTurn(
      't1',
      's',
      async () => {},
      () => [10],
    );
    const preview = await svc.previewRange('s', 't1', 'chat');
    const result = await svc.rollbackRange('s', 't1', 'chat', preview.revision);
    expect(result.ok).toBe(true);
    await new Promise(resolve => setTimeout(resolve, 5));
    await svc.runTurn(
      't2',
      's',
      async () => {},
      () => [20],
    );
    await vi.waitFor(async () => expect((await svc.turns('s')).map(t => t.turnId)).toEqual(['t2']));
    expect((await svc.undoRange('s', result.rangeId!)).ok).toBe(false);
    expect(messages).toEqual([]);
  });

  it('正常提交按起点分页读取归档，不逐轮扫描全会话', async () => {
    const { svc } = makeCheckpointService();
    const readEntries = vi.fn(async (_session: string, { after }: { after?: number; limit: number }) => {
      expect(after).toBeGreaterThan(Date.now() - 1000);
      return [];
    });
    const getFullHistory = vi.fn(async () => {
      throw new Error('must not scan full history');
    });
    svc.setDeps({
      memory: { use: { readEntries, getFullHistory } } as never,
      emitMessagesDeleted: () => {},
      emitMessagesInserted: () => {},
      emitHistoryChanged: () => {},
      emitChanged: () => {},
    });
    await svc.runTurn(
      't1',
      's',
      async () => {},
      () => [10],
    );
    expect(readEntries).toHaveBeenCalledTimes(1);
    expect(getFullHistory).not.toHaveBeenCalled();
    expect((await svc.turns('s'))[0]).toMatchObject({ turnId: 't1', chat: true });
  });

  it('清单只记了后段的时间戳时，预览从历史里更早的、带目标回合 id 的输入开始', async () => {
    const { svc } = makeCheckpointService();
    const messages: Message[] = [
      { role: 'user', content: 'first', timestamp: 5, metadata: { turnId: 't1' } },
      { role: 'assistant', content: 'reply', timestamp: 10, metadata: { turnId: 't1' } },
      { role: 'user', content: 'next', timestamp: 20, metadata: { turnId: 't2' } },
    ];
    svc.setDeps({
      memory: {
        use: {
          getFullHistory: async () => messages,
          readEntries: readEntriesOf(messages),
        },
      } as never,
      emitMessagesDeleted: () => {},
      emitMessagesInserted: () => {},
      emitHistoryChanged: () => {},
      emitChanged: () => {},
    });
    await svc.runTurn(
      't1',
      's',
      async () => {},
      () => [10],
    );
    await svc.runTurn(
      't2',
      's',
      async () => {},
      () => [20],
    );
    const preview = await svc.previewRange('s', 't1', 'chat');
    expect(preview.messageCount).toBe(3);
    expect(preview.complete).toBe(true);
  });

  it('这一段里有一轮没有检查点：不能执行，它列在最后', async () => {
    const { svc } = makeCheckpointService();
    const messages: Message[] = ['t1', '没有检查点的', 't2'].map((turnId, i) => ({
      role: 'user',
      content: turnId,
      timestamp: 10 * (i + 1),
      metadata: { turnId },
    }));
    svc.setDeps({
      memory: { use: { getFullHistory: async () => messages, readEntries: readEntriesOf(messages) } } as never,
      emitMessagesDeleted: () => {},
      emitMessagesInserted: () => {},
      emitHistoryChanged: () => {},
      emitChanged: () => {},
    });
    for (const [turnId, timestamp] of [
      ['t1', 10],
      ['t2', 30],
    ] as const) {
      await svc.runTurn(
        turnId,
        's',
        async () => {},
        () => [timestamp],
      );
    }
    expect(await svc.previewRange('s', 't1', 'chat')).toMatchObject({
      turnIds: ['t1', 't2', '没有检查点的'],
      complete: false,
    });
  });

  it('目标边界同毫秒含其他回合或无归属消息时拒绝', async () => {
    const { svc } = makeCheckpointService();
    const messages: Message[] = [
      { role: 'user', content: 'unknown', timestamp: 10 },
      { role: 'user', content: 'target', timestamp: 10, metadata: { turnId: 't1' } },
    ];
    svc.setDeps({
      memory: {
        use: {
          getFullHistory: async () => messages,
          readEntries: readEntriesOf(messages),
        },
      } as never,
      emitMessagesDeleted: () => {},
      emitMessagesInserted: () => {},
      emitHistoryChanged: () => {},
      emitChanged: () => {},
    });
    await svc.runTurn(
      't1',
      's',
      async () => {},
      () => [10],
    );
    expect((await svc.previewRange('s', 't1', 'chat')).complete).toBe(false);
  });

  it('撤销同毫秒多条目标消息时逐条恢复，同时来两次的只做一次', async () => {
    const { svc } = makeCheckpointService();
    const messages: Message[] = [
      { role: 'user', content: 'first', timestamp: 10, metadata: { turnId: 't1' } },
      { role: 'assistant', content: 'second', timestamp: 10, metadata: { turnId: 't1' } },
    ];
    svc.setDeps({
      memory: {
        use: {
          getFullHistory: async () => [...messages],
          readEntries: readEntriesOf(messages),
          deleteMessagesByTimestamps: async () => {
            const count = messages.length;
            messages.splice(0);
            return count;
          },
          saveMessage: async (_session: string, message: Message) => {
            messages.push(message);
          },
        },
      } as never,
      emitMessagesDeleted: () => {},
      emitMessagesInserted: () => {},
      emitHistoryChanged: () => {},
      emitChanged: () => {},
    });
    await svc.runTurn(
      't1',
      's',
      async () => {},
      () => [10],
    );
    const preview = await svc.previewRange('s', 't1', 'chat');
    expect(preview.complete).toBe(true);
    const rewound = await svc.rollbackRange('s', 't1', 'chat', preview.revision);
    expect(rewound.ok).toBe(true);
    expect(await Promise.all([1, 2].map(() => svc.undoRange('s', rewound.rangeId!)))).toMatchObject([
      { ok: true, turnIds: ['t1'] },
      { ok: false, turnIds: [] },
    ]);
    expect(messages.map(m => m.content)).toEqual(['first', 'second']);
  });

  it('范围预览从目标回合开始，检测后续历史变化', async () => {
    const { svc } = makeCheckpointService();
    const messages: Message[] = [
      { role: 'user', content: 'first', timestamp: 10, metadata: { turnId: 't1' } },
      { role: 'user', content: 'second', timestamp: 20, metadata: { turnId: 't2' } },
    ];
    svc.setDeps({
      memory: {
        use: {
          getFullHistory: async () => messages,
          readEntries: readEntriesOf(messages),
        },
      } as never,
      emitMessagesDeleted: () => {},
      emitMessagesInserted: () => {},
      emitHistoryChanged: () => {},
      emitChanged: () => {},
    });
    await svc.runTurn(
      't1',
      's',
      async () => {},
      () => [10],
    );
    await svc.runTurn(
      't2',
      's',
      async () => {},
      () => [20],
    );
    const preview = await svc.previewRange('s', 't1', 'chat');
    expect(preview.turnIds).toEqual(['t1', 't2']);
    expect(preview.messageCount).toBe(2);
    messages.push({ role: 'assistant', content: 'late', timestamp: 30 });
    const expired = await svc.rollbackRange('s', 't1', 'chat', preview.revision);
    expect(expired.ok).toBe(false);
    expect(toSource(expired.errors[0].reason)).toBe('范围检查点不完整，或预览已过期');
  });
  it('范围回滚按后缀删聊天和逆序还原文件，并能撤销', async () => {
    const { svc, disk, files } = makeCheckpointService();
    disk.set('/w/a.txt', 'before');
    const messages: Message[] = [
      { role: 'user', content: 'first', timestamp: 10, metadata: { turnId: 't1' } },
      { role: 'user', content: 'second', timestamp: 20, metadata: { turnId: 't2' } },
      { role: 'assistant', content: 'answer', timestamp: 30, metadata: { turnId: 't2' } },
    ];
    svc.setDeps({
      memory: {
        use: {
          getFullHistory: async () => [...messages],
          readEntries: readEntriesOf(messages),
          deleteMessagesByTimestamps: async (_s: string, timestamps: number[]) => {
            const before = messages.length;
            for (let i = messages.length - 1; i >= 0; i--)
              if (timestamps.includes(messages[i].timestamp!)) messages.splice(i, 1);
            return before - messages.length;
          },
          saveMessage: async (_s: string, message: Message) => {
            messages.push(message);
            messages.sort((a, b) => a.timestamp! - b.timestamp!);
          },
        },
      } as never,
      emitMessagesDeleted: () => {},
      emitMessagesInserted: () => {},
      emitHistoryChanged: () => {},
      emitChanged: () => {},
    });
    await svc.runTurn(
      't1',
      's',
      () => files.writeFile('/w/a.txt', 'first'),
      () => [10],
    );
    await svc.runTurn(
      't2',
      's',
      () => files.writeFile('/w/a.txt', 'second'),
      () => [20],
    );
    const preview = await svc.previewRange('s', 't1', 'code-and-chat');
    expect(preview.complete).toBe(true);
    const result = await svc.rollbackRange('s', 't1', 'code-and-chat', preview.revision, CREDENTIAL);
    expect(result.ok).toBe(true);
    expect(disk.get('/w/a.txt')).toBe('before');
    expect(messages).toEqual([]);
    expect((await svc.undoRange('s', result.rangeId!, CREDENTIAL)).ok).toBe(true);
    expect(disk.get('/w/a.txt')).toBe('second');
    expect(messages.map(m => m.timestamp)).toEqual([10, 20, 30]);
  });
  it('范围回滚删对话之前历史又变了：报错、不删消息，恢复记录照样交回', async () => {
    const { svc, storage } = makeCheckpointService();
    const messages: Message[] = [{ role: 'user', content: 'first', timestamp: 10, metadata: { turnId: 't1' } }];
    const deleted: number[][] = [];
    svc.setDeps({
      memory: {
        use: {
          getFullHistory: async () => [...messages],
          readEntries: readEntriesOf(messages),
          deleteMessagesByTimestamps: async (_s: string, timestamps: number[]) => {
            deleted.push(timestamps);
            return timestamps.length;
          },
        },
      } as never,
      emitMessagesDeleted: () => {},
      emitMessagesInserted: () => {},
      emitHistoryChanged: () => {},
      emitChanged: () => {},
    });
    await svc.runTurn(
      't1',
      's',
      async () => {},
      () => [10],
    );
    const preview = await svc.previewRange('s', 't1', 'chat');
    // 恢复记录写下之后、删消息之前，会话里多了一条
    const write = storage.writeFile;
    storage.writeFile = async (uri: string, data: string | Uint8Array) => {
      await write(uri, data);
      if (uri.includes('range-undo-')) messages.push({ role: 'user', content: 'late', timestamp: 20 });
    };
    const result = await svc.rollbackRange('s', 't1', 'chat', preview.revision);
    expect(result).toMatchObject({ ok: false, deletedMessages: 0, removedMessages: [] });
    expect(result.errors.map(error => toSource(error.reason))).toEqual(['范围回滚期间历史发生变化']);
    expect(result.rangeId).toEqual(expect.any(String));
    expect(deleted).toEqual([]);
  });
  it('撤销记录写失败不删消息；撤销写回中断后重试不重复写入，每次只报这次真写下的位置', async () => {
    const { svc, storage } = makeCheckpointService();
    const messages: Message[] = [
      { role: 'user', content: 'first', timestamp: 10, metadata: { turnId: 't1' } },
      { role: 'assistant', content: 'answer', timestamp: 20, metadata: { turnId: 't1' } },
    ];
    let saveCalls = 0;
    const inserted: Array<[string, number[]]> = [];
    svc.setDeps({
      memory: {
        use: {
          getFullHistory: async () => [...messages],
          readEntries: readEntriesOf(messages),
          deleteMessagesByTimestamps: async () => {
            messages.splice(0);
            return 2;
          },
          saveMessage: async (_s: string, m: Message) => {
            if (++saveCalls === 2) throw new Error('transient');
            messages.push(m);
          },
        },
      } as never,
      emitMessagesDeleted: () => {},
      emitMessagesInserted: (sessionId, timestamps) => void inserted.push([sessionId, timestamps]),
      emitHistoryChanged: () => {},
      emitChanged: () => {},
    });
    await svc.runTurn(
      't1',
      's',
      async () => {},
      () => [10],
    );
    const preview = await svc.previewRange('s', 't1', 'chat');
    const write = storage.writeFile;
    storage.writeFile = async (uri: string, data: string | Uint8Array) => {
      if (uri.includes('range-undo-')) throw new Error('disk full');
      return write(uri, data);
    };
    expect((await svc.rollbackRange('s', 't1', 'chat', preview.revision)).ok).toBe(false);
    expect(messages).toHaveLength(2);
    storage.writeFile = write;
    const result = await svc.rollbackRange('s', 't1', 'chat', preview.revision);
    expect(result.ok).toBe(true);
    messages.push({ role: 'user', content: 'new tail', timestamp: 30 });
    expect((await svc.undoRange('s', result.rangeId!)).ok).toBe(false);
    expect(messages.map(m => m.timestamp)).toEqual([30]);
    expect(inserted).toEqual([]);
    messages.splice(0);
    expect((await svc.undoRange('s', result.rangeId!)).ok).toBe(false);
    expect(messages.map(m => m.timestamp)).toEqual([10]);
    expect(inserted).toEqual([['s', [10]]]);
    expect((await svc.undoRange('s', result.rangeId!)).ok).toBe(true);
    expect(messages.map(m => m.timestamp)).toEqual([10, 20]);
    expect(inserted.slice(1)).toEqual([['s', [20]]]);
  });
  it('只回代码时同一路径按后向顺序复原；外部改写会留下冲突', async () => {
    const { svc, disk, files } = makeCheckpointService();
    disk.set('/w/shared.txt', 'original');
    const messages: Message[] = [
      { role: 'user', content: 'one', timestamp: 10, metadata: { turnId: 't1' } },
      { role: 'user', content: 'two', timestamp: 20, metadata: { turnId: 't2' } },
    ];
    svc.setDeps({
      memory: {
        use: {
          getFullHistory: async () => messages,
          readEntries: readEntriesOf(messages),
        },
      } as never,
      emitMessagesDeleted: () => {},
      emitMessagesInserted: () => {},
      emitHistoryChanged: () => {},
      emitChanged: () => {},
    });
    await svc.runTurn(
      't1',
      's',
      () => files.writeFile('/w/shared.txt', 'one'),
      () => [10],
    );
    await svc.runTurn(
      't2',
      's',
      () => files.writeFile('/w/shared.txt', 'two'),
      () => [20],
    );
    const preview = await svc.previewRange('s', 't1', 'code');
    const rewound = await svc.rollbackRange('s', 't1', 'code', preview.revision, CREDENTIAL);
    expect(rewound.ok).toBe(true);
    expect(disk.get('/w/shared.txt')).toBe('original');
    disk.set('/w/shared.txt', 'outside');
    const undone = await svc.undoRange('s', rewound.rangeId!, CREDENTIAL);
    expect(undone.ok).toBe(false);
    expect(disk.get('/w/shared.txt')).toBe('outside');
  });
  it('只回代码的范围回滚撤销：没有删掉的消息，不读对话历史，文件回到回滚之前', async () => {
    const { svc, disk, files } = makeCheckpointService();
    disk.set('/w/a.txt', 'original');
    const messages: Message[] = [{ role: 'user', content: 'one', timestamp: 10, metadata: { turnId: 't1' } }];
    svc.setDeps({
      memory: { use: { getFullHistory: async () => messages, readEntries: readEntriesOf(messages) } } as never,
      emitMessagesDeleted: () => {},
      emitMessagesInserted: () => {},
      emitHistoryChanged: () => {},
      emitChanged: () => {},
    });
    await svc.runTurn(
      't1',
      's',
      () => files.writeFile('/w/a.txt', 'one'),
      () => [10],
    );
    const preview = await svc.previewRange('s', 't1', 'code');
    const rewound = await svc.rollbackRange('s', 't1', 'code', preview.revision, CREDENTIAL);
    expect(rewound).toMatchObject({ ok: true, deletedMessages: 0 });
    expect(disk.get('/w/a.txt')).toBe('original');
    // 撤销时记忆读不到（提供者撤回了登记）：没有要放回的消息，撤销不碰它
    svc.setDeps({
      memory: {
        use: {
          getFullHistory: async () => {
            throw new Error('记忆读不到');
          },
        },
      } as never,
      emitMessagesDeleted: () => {},
      emitMessagesInserted: () => {},
      emitHistoryChanged: () => {},
      emitChanged: () => {},
    });
    expect(await svc.undoRange('s', rewound.rangeId!, CREDENTIAL)).toMatchObject({
      ok: true,
      errors: [],
      conflicts: [],
    });
    expect(disk.get('/w/a.txt')).toBe('one');
    expect(messages).toHaveLength(1);
  });
  it('回合之后又被改过的文件不覆盖、列进 conflicts，其余照常回滚', async () => {
    const { svc, disk, files } = makeCheckpointService();
    disk.set('/w/a.txt', 'a0');
    disk.set('/w/b.txt', 'b0');
    await turn(svc, 's', 't1', async () => {
      await files.writeFile('/w/a.txt', 'a1');
      await files.writeFile('/w/b.txt', 'b1');
      await files.writeFile('/w/n.txt', 'n');
    });
    disk.set('/w/a.txt', 'user-edit');

    const result = await svc.rollback('s', 't1', 'code', CREDENTIAL);
    expect(result).toMatchObject({
      ok: true,
      restored: ['/w/b.txt'],
      deleted: ['/w/n.txt'],
      errors: [],
      conflicts: ['/w/a.txt'],
    });
    expect(disk.get('/w/a.txt')).toBe('user-edit');
    expect(disk.get('/w/b.txt')).toBe('b0');
    expect(disk.has('/w/n.txt')).toBe(false);
  });

  it('因此没动的写进日志：停机时做完的，发起的一方收不到结果；都做成了的不写', async () => {
    const { svc, disk, files, warns } = makeCheckpointService();
    for (const name of ['a', 'b']) disk.set(`/w/${name}`, '原样');
    for (const name of ['a', 'b']) await turn(svc, 's', `t-${name}`, () => files.writeFile(`/w/${name}`, '改过'));
    await svc.rollback('s', 't-a', 'code', CREDENTIAL);
    expect(warns).toEqual([]);
    disk.set('/w/b', '主人存的');
    await svc.rollback('s', 't-b', 'code', CREDENTIAL);
    expect(warns).toEqual([expect.stringMatching(/没做全 .*\/t-b: \/w\/b 之后又被改过，没有动$/)]);
  });

  it('本轮新建、之后又被改过的不删；本轮删掉、之后原处又有了文件的不写回', async () => {
    const { svc, disk, files } = makeCheckpointService();
    disk.set('/w/d.txt', 'd0');
    await turn(svc, 's', 't1', async () => {
      await files.writeFile('/w/n.txt', 'n');
      await files.delete('/w/d.txt');
    });
    disk.set('/w/n.txt', 'n-edit');
    disk.set('/w/d.txt', 'd-new');

    const result = await svc.rollback('s', 't1', 'code', CREDENTIAL);
    expect(result).toMatchObject({ ok: true, restored: [], deleted: [] });
    expect([...result.conflicts].sort()).toEqual(['/w/d.txt', '/w/n.txt']);
    expect(disk.get('/w/n.txt')).toBe('n-edit');
    expect(disk.get('/w/d.txt')).toBe('d-new');
  });

  it('移动之后目标被改过：不移回，目标留着改过的内容；源端照这一轮之前的样子写回', async () => {
    const { svc, disk, files } = makeCheckpointService();
    disk.set('/w/f.txt', 'f0');
    await turn(svc, 's', 't1', async () => {
      await files.writeFile('/w/f.txt', 'f1');
      await files.move('/w/f.txt', '/w/g.txt');
    });
    disk.set('/w/g.txt', 'g-edit');

    const result = await svc.rollback('s', 't1', 'code', CREDENTIAL);
    expect(result).toMatchObject({ ok: true, conflicts: ['/w/g.txt'], restored: ['/w/f.txt'] });
    expect(disk.get('/w/g.txt')).toBe('g-edit');
    expect(disk.get('/w/f.txt')).toBe('f0');
  });

  it('别的会话在这一轮之后改同一个文件：同样跳过；什么都没动的回滚不留撤销', async () => {
    const { svc, disk, files } = makeCheckpointService();
    disk.set('/w/a.txt', 'a0');
    await turn(svc, 's1', 't1', () => files.writeFile('/w/a.txt', 'by-s1'));
    await turn(svc, 's2', 't2', () => files.writeFile('/w/a.txt', 'by-s2'));

    expect(await svc.rollback('s1', 't1', 'code', CREDENTIAL)).toMatchObject({ ok: true, conflicts: ['/w/a.txt'] });
    expect(disk.get('/w/a.txt')).toBe('by-s2');
    expect((await svc.undoRollback('s1', 't1', CREDENTIAL)).errors).toEqual([{ path: '', reason: t('noUndo') }]);
  });

  it('先回滚后一轮、再回滚前一轮：两轮都照常回滚', async () => {
    const { svc, disk, files } = makeCheckpointService();
    disk.set('/w/a.txt', 'a0');
    await turn(svc, 's', 't1', () => files.writeFile('/w/a.txt', 'a1'));
    await turn(svc, 's', 't2', () => files.writeFile('/w/a.txt', 'a2'));

    expect(await svc.rollback('s', 't2', 'code', CREDENTIAL)).toMatchObject({ ok: true, conflicts: [] });
    expect(await svc.rollback('s', 't1', 'code', CREDENTIAL)).toMatchObject({ ok: true, conflicts: [] });
    expect(disk.get('/w/a.txt')).toBe('a0');
  });

  it('比不了的（回滚方读不出现在的样子）不动，原因进 errors', async () => {
    const { svc, disk, files, unreadable } = makeCheckpointService();
    disk.set('/w/a.txt', 'a0');
    await turn(svc, 's', 't1', () => files.writeFile('/w/a.txt', 'a1'));
    unreadable.add('/w/a.txt');

    const result = await svc.rollback('s', 't1', 'code', CREDENTIAL);
    expect(result).toMatchObject({ ok: false, restored: [], conflicts: [] });
    expect(result.errors.map(error => error.path)).toEqual(['/w/a.txt']);
    unreadable.delete('/w/a.txt');
    expect(disk.get('/w/a.txt')).toBe('a1');
  });
});

describe('checkpoint 只回对话', () => {
  it('删这一轮的消息、发两个事件，文件不动', async () => {
    const { svc, disk, files } = makeCheckpointService();
    const stored = [
      { role: 'user', content: '改一下', timestamp: 101, metadata: { turnId: 't1' } },
      { role: 'assistant', content: '改好了', timestamp: 102, metadata: { turnId: 't1' } },
    ] as Message[];
    const { deleted, emitted } = withMemory(svc, stored);
    vi.useFakeTimers({ toFake: ['Date'] });
    vi.setSystemTime(100);
    disk.set('/w/a.txt', 'a0');
    await turn(svc, 's', 't1', () => files.writeFile('/w/a.txt', 'a1'));
    vi.useRealTimers();

    const result = await svc.rollback('s', 't1', 'chat', CREDENTIAL);
    expect(result).toEqual({
      ok: true,
      restored: [],
      deleted: [],
      errors: [],
      conflicts: [],
      deletedMessages: 2,
      removedMessages: stored,
    });
    expect(deleted).toEqual([[101, 102]]);
    expect(emitted).toEqual(['messages-deleted s', 'history s']);
    expect(disk.get('/w/a.txt')).toBe('a1');
  });
});

describe('checkpoint 撤销回滚', () => {
  it('文件回到回滚之前：改写的写回、回滚删掉的新建文件写回、删掉的又删掉；撤销之后能再回滚', async () => {
    const { svc, disk, files } = makeCheckpointService();
    disk.set('/w/a.txt', 'a0');
    disk.set('/w/d.txt', 'd0');
    await turn(svc, 's', 't1', async () => {
      await files.writeFile('/w/a.txt', 'a1');
      await files.writeFile('/w/n.txt', 'n1');
      await files.delete('/w/d.txt');
    });
    await svc.rollback('s', 't1', 'code', CREDENTIAL);
    expect([disk.get('/w/a.txt'), disk.get('/w/n.txt'), disk.get('/w/d.txt')]).toEqual(['a0', undefined, 'd0']);

    const undone = await svc.undoRollback('s', 't1', CREDENTIAL);
    expect(undone).toMatchObject({ ok: true, errors: [], conflicts: [], deletedMessages: 0 });
    expect([...undone.restored].sort()).toEqual(['/w/a.txt', '/w/n.txt']);
    expect(undone.deleted).toEqual(['/w/d.txt']);
    expect([disk.get('/w/a.txt'), disk.get('/w/n.txt'), disk.has('/w/d.txt')]).toEqual(['a1', 'n1', false]);
    expect(
      [...disk.keys()].filter(key => key.startsWith(`${ROOT}/s/t1/undo/`)),
      '撤销记录的备份删掉',
    ).toEqual([]);

    expect(await svc.rollback('s', 't1', 'code', CREDENTIAL)).toMatchObject({ ok: true, conflicts: [] });
    expect(disk.get('/w/a.txt')).toBe('a0');
  });

  it('回滚之后又被改过的文件不动、列出，其余照常撤销', async () => {
    const { svc, disk, files } = makeCheckpointService();
    disk.set('/w/a.txt', 'a0');
    disk.set('/w/b.txt', 'b0');
    await turn(svc, 's', 't1', async () => {
      await files.writeFile('/w/a.txt', 'a1');
      await files.writeFile('/w/b.txt', 'b1');
    });
    await svc.rollback('s', 't1', 'code', CREDENTIAL);
    disk.set('/w/a.txt', 'user-edit');

    expect(await svc.undoRollback('s', 't1', CREDENTIAL)).toMatchObject({
      ok: true,
      conflicts: ['/w/a.txt'],
      restored: ['/w/b.txt'],
    });
    expect(disk.get('/w/a.txt')).toBe('user-edit');
    expect(disk.get('/w/b.txt')).toBe('b1');
  });

  it('回滚过、没撤销的一轮再回滚文件：拒绝，磁盘与撤销记录不动；只回对话照常', async () => {
    const { svc, disk, files } = makeCheckpointService();
    withMemory(svc);
    disk.set('/w/a.txt', 'a0');
    await turn(svc, 's', 't1', () => files.writeFile('/w/a.txt', 'a1'));
    await svc.rollback('s', 't1', 'code', CREDENTIAL);

    for (const scope of ['code', 'code-and-chat'] as const) {
      expect(await svc.rollback('s', 't1', scope, CREDENTIAL)).toMatchObject({
        ok: false,
        errors: [{ path: '', reason: t('alreadyRewound') }],
      });
    }
    expect(disk.get('/w/a.txt')).toBe('a0');
    expect(await svc.rollback('s', 't1', 'chat', CREDENTIAL)).toMatchObject({ ok: true, errors: [] });
    expect(await svc.undoRollback('s', 't1', CREDENTIAL)).toMatchObject({ ok: true, restored: ['/w/a.txt'] });
  });

  it('撤销时没给凭据：每一条都报错、文件不动，之后带凭据再撤销照样做得成', async () => {
    const { svc, disk, files } = makeCheckpointService();
    for (const name of ['a', 'b']) disk.set(`/w/${name}`, '原样');
    await turn(svc, 's', 't1', async () => {
      for (const name of ['a', 'b']) await files.writeFile(`/w/${name}`, '改过');
    });
    await svc.rollback('s', 't1', 'code', CREDENTIAL);

    const reason = t('noCredential');
    expect((await svc.undoRollback('s', 't1')).errors).toEqual([
      { path: '/w/a', reason },
      { path: '/w/b', reason },
    ]);
    expect([disk.get('/w/a'), disk.get('/w/b')]).toEqual(['原样', '原样']);
    expect(await svc.undoRollback('s', 't1', CREDENTIAL)).toMatchObject({ ok: true, conflicts: [] });
    expect([disk.get('/w/a'), disk.get('/w/b')]).toEqual(['改过', '改过']);
  });

  it('没有可以撤销的回滚：没回滚过、撤销过的再撤销都报错', async () => {
    const { svc, disk, files } = makeCheckpointService();
    disk.set('/w/a.txt', 'a0');
    await turn(svc, 's', 't1', () => files.writeFile('/w/a.txt', 'a1'));
    const nothing = { ok: false, errors: [{ path: '', reason: t('noUndo') }] };

    expect(await svc.undoRollback('s', 't1', CREDENTIAL)).toMatchObject(nothing);
    await svc.rollback('s', 't1', 'code', CREDENTIAL);
    await svc.undoRollback('s', 't1', CREDENTIAL);
    expect(await svc.undoRollback('s', 't1', CREDENTIAL)).toMatchObject(nothing);
    expect(disk.get('/w/a.txt')).toBe('a1');
  });

  it('清单写不成：回滚的文件照样回滚完，写明不能撤销；撤销的文件照样撤销完，写明撤销记录没删掉、备份留着', async () => {
    const { svc, disk, storage, files } = makeCheckpointService();
    disk.set('/w/a.txt', 'a0');
    disk.set('/w/b.txt', 'b0');
    await turn(svc, 's', 't1', () => files.writeFile('/w/a.txt', 'a1'));
    await turn(svc, 's', 't2', () => files.writeFile('/w/b.txt', 'b1'));
    const write = storage.writeFile;
    let failing = '';
    storage.writeFile = async (uri: string, data: string | Uint8Array) => {
      if (uri === failing) throw new Error('disk full');
      await write(uri, data);
    };

    failing = `${ROOT}/s/t1/manifest.json`;
    expect(await svc.rollback('s', 't1', 'code', CREDENTIAL)).toMatchObject({
      ok: false,
      restored: ['/w/a.txt'],
      errors: [{ path: '', reason: t('undoNotSaved', { error: 'disk full' }) }],
    });
    expect(disk.get('/w/a.txt')).toBe('a0');

    failing = '';
    await svc.rollback('s', 't2', 'code', CREDENTIAL);
    failing = `${ROOT}/s/t2/manifest.json`;
    expect(await svc.undoRollback('s', 't2', CREDENTIAL)).toMatchObject({
      ok: false,
      restored: ['/w/b.txt'],
      errors: [{ path: '', reason: t('undoNotCleared', { error: 'disk full' }) }],
    });
    expect(disk.get('/w/b.txt')).toBe('b1');
    expect(
      [...disk.keys()].some(key => key.startsWith(`${ROOT}/s/t2/undo/`)),
      '清单还指着它',
    ).toBe(true);
  });

  it('同一轮的回滚与撤销同一时刻只跑一个，后到的报错', async () => {
    const { svc, disk, storage, files } = makeCheckpointService();
    disk.set('/w/a.txt', 'a0');
    await turn(svc, 's', 't1', () => files.writeFile('/w/a.txt', 'a1'));
    const read = storage.readFile;
    const reading = deferred();
    const proceed = deferred();
    storage.readFile = async (uri, encoding) => {
      if (uri.endsWith('/blobs/0.bin')) {
        reading.resolve();
        await proceed.promise;
      }
      return read(uri, encoding);
    };

    const first = svc.rollback('s', 't1', 'code', CREDENTIAL);
    await reading.promise;
    const busy = { ok: false, errors: [{ path: '', reason: t('rewinding') }] };
    expect(await svc.rollback('s', 't1', 'code', CREDENTIAL)).toMatchObject(busy);
    expect(await svc.undoRollback('s', 't1', CREDENTIAL)).toMatchObject(busy);
    proceed.resolve();
    expect(await first).toMatchObject({ ok: true, restored: ['/w/a.txt'] });
  });
});
