import { describe, expect, it, vi } from 'vitest';
import { type MemoryService, recentBefore } from '../../packages/api-memory/src/index.js';
import { type Message, WellKnownKinds } from '../../packages/schema-message/src/index.js';

// 读某个时间戳之前最近几条（判定与识图读上文共用）：截完、筛完不够时读的条数加倍再读，读完了就停

const said = (n: number, role: Message['role'] = 'user'): Message => ({ role, content: `#${n}`, timestamp: n });
const marker = (n: number): Message => ({
  role: 'system',
  kind: WellKnownKinds.EventMarker,
  content: '',
  timestamp: n,
});
const isChat = (m: Message): m is Message & { role: 'user' | 'assistant' } =>
  m.role === 'user' || m.role === 'assistant';

/** 按读法的口径取最近 limit 条：getFullHistory 事件标记也占条数，getHistory 只数对话消息 */
function memoryOf(history: Message[], full: boolean) {
  const fullRead = vi.fn(async (_sessionId: string, limit: number) => history.slice(-limit));
  const activeRead = vi.fn(async (_sessionId: string, limit: number) => {
    let seen = 0;
    let i = history.length;
    while (i > 0 && seen < limit) if (history[--i].kind !== WellKnownKinds.EventMarker) seen++;
    return history.slice(i);
  });
  const memory = (full
    ? { getHistory: activeRead, getFullHistory: fullRead }
    : { getHistory: activeRead }) as unknown as MemoryService;
  return { memory, reads: full ? fullRead : activeRead };
}

describe('recentBefore', () => {
  it('只取时间戳早于 before 的、keep 认的，取最近 limit 条按时间升序；不够时加倍再读', async () => {
    const history = [said(1), said(2, 'tool'), said(3), said(4, 'notice'), said(5), said(6), said(7), said(8), said(9)];
    const { memory, reads } = memoryOf(history, true);
    const got = await recentBefore(memory, 's', { before: 7, limit: 3, keep: isChat });
    expect(got.map(m => m.content)).toEqual(['#3', '#5', '#6']);
    expect(reads.mock.calls.map(([, limit]) => limit)).toEqual([6, 12]);
  });

  it('读完了（读回的不到要的条数）就停，交回有的；没给 before 时不截', async () => {
    const { memory, reads } = memoryOf([said(1), said(2)], true);
    expect((await recentBefore(memory, 's', { limit: 5, keep: isChat })).map(m => m.content)).toEqual(['#1', '#2']);
    expect(reads).toHaveBeenCalledTimes(1);
  });

  it('没有 getFullHistory 时读活跃历史，读完与否按只数对话消息的口径判', async () => {
    const { memory, reads } = memoryOf([said(1), marker(2), said(3), said(4)], false);
    expect((await recentBefore(memory, 's', { before: 4, limit: 2, keep: isChat })).map(m => m.content)).toEqual([
      '#1',
      '#3',
    ]);
    expect(reads.mock.calls.map(([, limit]) => limit)).toEqual([4]);
  });

  it('limit 为 0 时不读', async () => {
    const { memory, reads } = memoryOf([said(1)], true);
    expect(await recentBefore(memory, 's', { limit: 0, keep: isChat })).toEqual([]);
    expect(reads).not.toHaveBeenCalled();
  });
});
