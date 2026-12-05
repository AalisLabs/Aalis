import { describe, expect, it, vi } from 'vitest';
import { type MemoryService, recentBefore } from '../../packages/api-memory/src/index.js';
import type { Message } from '../../packages/schema-message/src/index.js';

// 读某个时间戳之前最近几条（判定与识图读上文共用）：截完、筛完不够时读的条数加倍再读，读完了就停

const said = (n: number, role: Message['role'] = 'user'): Message => ({ role, content: `#${n}`, timestamp: n });
const isChat = (m: Message): m is Message & { role: 'user' | 'assistant' } =>
  m.role === 'user' || m.role === 'assistant';

/** 完整历史取最近 limit 条 */
function memoryOf(history: Message[]) {
  const reads = vi.fn(async (_sessionId: string, limit: number) => history.slice(-limit));
  return { memory: { getFullHistory: reads } as unknown as MemoryService, reads };
}

describe('recentBefore', () => {
  it('只取时间戳早于 before 的、keep 认的，取最近 limit 条按时间升序；不够时加倍再读', async () => {
    const history = [said(1), said(2, 'tool'), said(3), said(4, 'notice'), said(5), said(6), said(7), said(8), said(9)];
    const { memory, reads } = memoryOf(history);
    const got = await recentBefore(memory, 's', { before: 7, limit: 3, keep: isChat });
    expect(got.map(m => m.content)).toEqual(['#3', '#5', '#6']);
    expect(reads.mock.calls.map(([, limit]) => limit)).toEqual([6, 12]);
  });

  it('读完了（读回的不到要的条数）就停，交回有的；没给 before 时不截', async () => {
    const { memory, reads } = memoryOf([said(1), said(2)]);
    expect((await recentBefore(memory, 's', { limit: 5, keep: isChat })).map(m => m.content)).toEqual(['#1', '#2']);
    expect(reads).toHaveBeenCalledTimes(1);
  });

  it('limit 为 0 时不读', async () => {
    const { memory, reads } = memoryOf([said(1)]);
    expect(await recentBefore(memory, 's', { limit: 0, keep: isChat })).toEqual([]);
    expect(reads).not.toHaveBeenCalled();
  });
});
