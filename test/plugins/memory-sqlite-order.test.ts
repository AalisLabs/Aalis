import { beforeEach, describe, expect, it } from 'vitest';
import { SQLiteMemoryService } from '../../packages/plugin-memory-sqlite/src/index.js';

// ════════════════════════════════════════════════════════════
// getHistory/getFullHistory 排序回归：同毫秒消息必须按插入序稳定返回。
// timestamp 只有毫秒精度，同一轮的 assistant(toolCalls)+tool 合成对（如
// subtask 汇报组连续两次 Date.now()）常落同一毫秒；纯 timestamp 排序对
// 平票顺序不做承诺，实测会把 tool 排到 assistant 前面，随后被
// sanitizeToolCallHistory 当孤儿+不完整组整组丢弃。id 次键杜绝此事。
// ════════════════════════════════════════════════════════════

const { DatabaseSync } = process.getBuiltinModule('node:sqlite');

const SESSION = 'test:order:session';

function makeService(crossSessionMaxLimit?: number): SQLiteMemoryService {
  return new SQLiteMemoryService(new DatabaseSync(':memory:'), { logger: { warn() {} }, crossSessionMaxLimit });
}

async function seedSameMsToolPair(svc: SQLiteMemoryService): Promise<void> {
  await svc.saveMessage(SESSION, { role: 'user', content: '帮我查下天气', timestamp: 1000 });
  await svc.saveMessage(SESSION, {
    role: 'assistant',
    content: null,
    toolCalls: [{ id: 'call-1', type: 'function', function: { name: 'weather', arguments: '{}' } }],
    timestamp: 2000,
  });
  await svc.saveMessage(SESSION, { role: 'tool', content: '晴', toolCallId: 'call-1', timestamp: 2000 });
  await svc.saveMessage(SESSION, { role: 'user', content: '谢谢', timestamp: 3000 });
}

it.each([{ excludeSessionIds: ['skip'] }, { platform: 'web' }])('跨会话先过滤再取最近记录 %j', async query => {
  const svc = makeService();
  await svc.saveMessage('keep', { role: 'user', content: '保留', timestamp: 1, metadata: { platform: 'web' } });
  for (let i = 2; i <= 10; i++) await svc.saveMessage('skip', { role: 'user', content: '排除', timestamp: i });
  expect((await svc.getRecentMessagesAcrossSessions({ ...query, limit: 1 })).map(r => r.sessionId)).toEqual(['keep']);
});
it('跨会话以配置的上限为准', async () => {
  const svc = makeService(5001);
  await svc.appendEntries(
    's',
    Array.from({ length: 5002 }, (_, timestamp) => ({
      archived: false,
      message: { role: 'user', content: '正文', timestamp },
    })),
  );
  expect(await svc.getRecentMessagesAcrossSessions({ limit: 5002 })).toHaveLength(5001);
});
describe('SQLiteMemoryService 同毫秒排序稳定性', () => {
  let svc: SQLiteMemoryService;

  beforeEach(async () => {
    svc = makeService();
    await seedSameMsToolPair(svc);
  });

  it('getHistory：同毫秒的 assistant 与 tool 保持插入序（assistant 在前）', async () => {
    const history = await svc.getHistory(SESSION, 50);
    expect(history.map(m => m.role)).toEqual(['user', 'assistant', 'tool', 'user']);
    expect(history[1].toolCalls?.[0]?.id).toBe('call-1');
    expect(history[2].toolCallId).toBe('call-1');
  });

  it('getFullHistory：同上', async () => {
    const full = await svc.getFullHistory(SESSION, 50);
    expect(full.map(m => m.role)).toEqual(['user', 'assistant', 'tool', 'user']);
  });

  it('多组同毫秒平票下顺序整体等于插入序', async () => {
    const svc2 = makeService();
    for (let i = 0; i < 6; i++) {
      await svc2.saveMessage(SESSION, { role: i % 2 === 0 ? 'user' : 'assistant', content: `m${i}`, timestamp: 5000 });
    }
    const history = await svc2.getHistory(SESSION, 50);
    expect(history.map(m => m.content)).toEqual(['m0', 'm1', 'm2', 'm3', 'm4', 'm5']);
  });
});

it.each(['rangeQueryLimit', 'crossSessionMaxLimit'])('配置 %s 只取完整条数', async key => {
  const db = new DatabaseSync(':memory:');
  try {
    const svc = new SQLiteMemoryService(db, { logger: { warn() {} }, [key]: 1.5 });
    await seedSameMsToolPair(svc);
    if (key === 'rangeQueryLimit')
      expect((await svc.getMessagesBySessionRange(SESSION, 0, 4000)).map(m => m.timestamp)).toEqual([1000]);
    else
      expect((await svc.getRecentMessagesAcrossSessions({ limit: 10 })).map(r => r.message.timestamp)).toEqual([3000]);
  } finally {
    db.close();
  }
});
it.each([
  ['toolCalls', '{}'],
  ['toolCalls', '[{}]'],
  ['metadata', '{'],
  ['metadata', '[]'],
  ['segments', '[{}]'],
  ['segments', 'false'],
])('消息列 %s 的坏数据 %s 使读取失败', async (column, value) => {
  const db = new DatabaseSync(':memory:');
  try {
    const svc = new SQLiteMemoryService(db, { logger: { warn() {} } });
    await svc.saveMessage(SESSION, { role: 'user', content: '正文', timestamp: 1 });
    db.prepare(`UPDATE messages SET ${column} = ?`).run(value);
    await expect(svc.getHistory(SESSION)).rejects.toThrow('时间戳 1 的消息字段损坏');
  } finally {
    db.close();
  }
});
