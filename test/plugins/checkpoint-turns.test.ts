import { describe, expect, it, vi } from 'vitest';
import type { Message } from '../../packages/schema-message/src/index.js';
import { CREDENTIAL, makeCheckpointService, CHECKPOINT_ROOT as ROOT } from '../fixtures/checkpoint-disk.js';
import { readEntriesOf } from '../fixtures/memory-entries.js';

// ════════════════════════════════════════════════════════════
// 这个会话能回滚的回合（turns）：有清单的回合，新到旧，各写改没改文件、记没记下对话、文件回滚过还没撤销；它变了就发
// checkpoint:changed：提交（回收跑完之后）、途中停用过的一轮收尾、回滚了文件、撤销、清掉一个会话带会话 id，全清与淘汰别的会话
// 不带。
// ════════════════════════════════════════════════════════════

type Service = ReturnType<typeof makeCheckpointService>['svc'];

/** 注入记忆替身（存着 stored 这几条）与事件发出器：checkpoint:changed 记进交回的数组 */
function withDeps(svc: Service, stored: Message[] = []) {
  const changed: Array<string | undefined> = [];
  svc.setDeps({
    memory: {
      use: {
        readEntries: readEntriesOf(stored),
        getMessagesBySessionRange: async (_s: string, from: number, to: number) =>
          stored.filter(m => (m.timestamp as number) >= from && (m.timestamp as number) <= to),
        deleteMessagesByTimestamps: async (_s: string, timestamps: number[]) => timestamps.length,
      },
    } as never,
    emitMessagesDeleted: () => {},
    emitMessagesInserted: () => {},
    emitHistoryChanged: () => {},
    emitChanged: sessionId => void changed.push(sessionId),
  });
  return changed;
}

describe('checkpoint 能回滚的回合', () => {
  it('列出这个会话有清单的回合，新到旧，带改没改文件、有没有对话、回滚过没撤销', async () => {
    const { svc, disk, files } = makeCheckpointService();
    withDeps(svc, [{ role: 'user', content: '在吗', timestamp: 2005, metadata: { turnId: 't2' } }] as Message[]);
    disk.set('/w/a.txt', 'a0');
    vi.useFakeTimers({ toFake: ['Date'] });
    try {
      vi.setSystemTime(1000);
      await svc.runTurn('t1', 's', () => files.writeFile('/w/a.txt', 'a1'));
      vi.setSystemTime(2000);
      await svc.runTurn('t2', 's', async () => {});
      vi.setSystemTime(3000);
      await svc.runTurn('t3', 's', () => files.writeFile('/w/b.txt', 'b'));
    } finally {
      vi.useRealTimers();
    }
    await svc.rollback('s', 't3', 'code', CREDENTIAL);

    expect(await svc.turns('s')).toEqual([
      { turnId: 't3', files: true, chat: false, undo: true },
      { turnId: 't2', files: false, chat: true, undo: false },
      { turnId: 't1', files: true, chat: false, undo: false },
    ]);
    expect(await svc.turns('other')).toEqual([]);
  });

  it('提交（回收跑完之后）、回滚了文件、撤销、清掉会话各发一次带会话的 checkpoint:changed；只回对话不发；全清发不带会话的，没有可清的不发', async () => {
    const { svc, disk, files } = makeCheckpointService();
    const changed = withDeps(svc);
    await svc.clearAll();
    expect(changed, '没有可清的会话').toEqual([]);
    disk.set('/w/a.txt', 'a0');
    disk.set(`${ROOT}/s/crashed/blobs/0.bin`, 'x');
    await svc.runTurn('t1', 's', () => files.writeFile('/w/a.txt', 'a1'));
    await vi.waitFor(() => expect(changed).toEqual(['s']));
    expect(disk.has(`${ROOT}/s/crashed/blobs/0.bin`), '回收跑完才发').toBe(false);

    await svc.rollback('s', 't1', 'code', CREDENTIAL);
    await svc.rollback('s', 't1', 'chat', CREDENTIAL);
    expect(changed).toEqual(['s', 's']);
    await svc.undoRollback('s', 't1', CREDENTIAL);
    expect(changed).toEqual(['s', 's', 's']);
    await svc.clearSession('s');
    expect(changed).toEqual(['s', 's', 's', 's']);

    await svc.runTurn('t2', 's2', () => files.writeFile('/w/b.txt', 'b'));
    await vi.waitFor(() => expect(changed).toHaveLength(5));
    await svc.clearAll();
    expect(changed).toEqual(['s', 's', 's', 's', 's2', undefined]);
  });

  it('只有对话时检查点停用过，之后这一轮又叫工具改了几次文件：列成改过文件，这一轮收尾时 checkpoint:changed 再发一次', async () => {
    const { svc, files } = makeCheckpointService();
    const stored: Message[] = [];
    const changed = withDeps(svc, stored);
    const turn = { turnId: 't1', chat: true, undo: false };
    const run = async () => {
      await svc.flushAll();
      await vi.waitFor(() => expect(changed).toEqual(['s']));
      expect(await svc.turns('s')).toEqual([{ ...turn, files: false }]);
      const toolCalls = [{ id: 'c', type: 'function' as const, function: { name: 'file_write', arguments: '{}' } }];
      stored.push({ role: 'assistant', content: '', toolCalls, timestamp: Date.now(), metadata: { turnId: 't1' } });
      await files.writeFile('/w/a.txt', 'a');
      await files.writeFile('/w/b.txt', 'b');
    };
    await svc.runTurn('t1', 's', run, () => [10]);
    await svc.turnEnded('s', 't1');
    expect(changed).toEqual(['s', 's']);
    expect(await svc.turns('s')).toEqual([{ ...turn, files: true }]);
  });

  it('还什么都没有时检查点停用过，之后这一轮才改文件：照样改得了，没有它的检查点', async () => {
    const { svc, disk, files } = makeCheckpointService();
    const changed = withDeps(svc);
    await svc.runTurn('t1', 's', async () => {
      await svc.flushAll();
      await files.writeFile('/w/a.txt', 'a');
    });
    expect([disk.get('/w/a.txt'), await svc.turns('s'), changed]).toEqual(['a', [], []]);
  });

  it('提交时淘汰了别的会话：另发一次不带会话的；会话目录都读不出、没淘汰成的不发', async () => {
    const { svc, storage, files, unreadable } = makeCheckpointService({ keepSessions: 1 });
    const changed = withDeps(svc);
    await svc.runTurn('t1', 's1', () => files.writeFile('/w/a.txt', 'a'));
    await vi.waitFor(() => expect(changed).toEqual(['s1']));
    // 列目录交回修改时间：s1 旧、s2 新；读不出属性的不列（同本机存储）
    const list = storage.list;
    storage.list = async (uri: string) => {
      const listed = await list(uri);
      const entries = listed.entries
        .filter(entry => !unreadable.has(entry.uri))
        .map(entry => ({ ...entry, mtime: new Date(entry.uri.includes('/s1') ? 1000 : 2000).toISOString() }));
      return { ...listed, entries };
    };
    await svc.runTurn('t2', 's2', () => files.writeFile('/w/b.txt', 'b'));
    await vi.waitFor(() => expect(changed).toEqual(['s1', undefined, 's2']));
    expect(await svc.turns('s1')).toEqual([]);

    unreadable.add(`${ROOT}/s2`).add(`${ROOT}/s3`);
    await svc.runTurn('t3', 's3', () => files.writeFile('/w/c.txt', 'c'));
    await vi.waitFor(() => expect(changed).toEqual(['s1', undefined, 's2', 's3']));
    expect(await svc.turns('s2'), '读不出修改时间的不淘汰').toHaveLength(1);
  });

  it('刚提交的会话与别的会话修改时间相同，也不淘汰它', async () => {
    const { svc, storage, files } = makeCheckpointService({ keepSessions: 1 });
    const changed = withDeps(svc);
    const list = storage.list;
    storage.list = async (uri: string) => {
      const { entries } = await list(uri);
      return { entries: entries.map(entry => ({ ...entry, mtime: new Date(1000).toISOString() })) };
    };
    await svc.runTurn('t1', 's1', () => files.writeFile('/w/a.txt', 'a'));
    await vi.waitFor(() => expect(changed).toEqual(['s1']));
    await svc.runTurn('t2', 's2', () => files.writeFile('/w/b.txt', 'b'));
    await vi.waitFor(() => expect(changed.at(-1)).toBe('s2'));
    expect(await svc.turns('s2')).toHaveLength(1);
  });
});
