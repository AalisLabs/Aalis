import { describe, expect, it, vi } from 'vitest';
import { type MemoryService, readSince } from '../../packages/api-memory/src/index.js';
import type { Message } from '../../packages/schema-message/src/index.js';

// 从某一刻起往后读（画像与关系图的提取窗口）：那一刻起的全部，连同它之前最近几条作上文；读的是含归档的完整历史，
// 不够时读的条数加倍再读

const said = (n: number, role: Message['role'] = 'user'): Message => ({ role, content: `#${n}`, timestamp: n });
const upTo = (n: number) => Array.from({ length: n }, (_, i) => said(i + 1));
const isUser = (m: Message) => m.role === 'user';
const contents = (messages: Message[]) => messages.map(m => m.content);

/** 最早的 archived 条归档了：完整历史（getFullHistory）照样有，活跃历史（getHistory）没有；都取最近 limit 条 */
function memoryOf(history: Message[], { archived = 0, full = true } = {}) {
  const fullRead = vi.fn(async (_sessionId: string, limit: number) => history.slice(-limit));
  const activeRead = vi.fn(async (_sessionId: string, limit: number) => history.slice(archived).slice(-limit));
  const memory = (full
    ? { getHistory: activeRead, getFullHistory: fullRead }
    : { getHistory: activeRead }) as unknown as MemoryService;
  return { memory, reads: full ? fullRead : activeRead };
}

describe('readSince', () => {
  it('时间戳不早于 since 的全部，连同之前最近 lead 条，按时间升序；读回的够不着 since 或上文不够时加倍再读', async () => {
    const { memory, reads } = memoryOf(upTo(50));
    const got = await readSince(memory, 's', { since: 40, lead: 2, keep: isUser });
    expect(contents(got.lead)).toEqual(['#38', '#39']);
    expect(contents(got.window)).toEqual(Array.from({ length: 11 }, (_, i) => `#${40 + i}`));
    expect(reads.mock.calls.map(([, limit]) => limit)).toEqual([6, 12, 24]);
  });

  it('keep 不认的不进窗口，也不占上文的名额', async () => {
    const history = upTo(10).map(m => (m.timestamp === 8 || m.timestamp === 9 ? { ...m, role: 'tool' as const } : m));
    const { memory } = memoryOf(history);
    const got = await readSince(memory, 's', { since: 9, lead: 2, keep: isUser });
    expect(contents(got.lead)).toEqual(['#6', '#7']);
    expect(contents(got.window)).toEqual(['#10']);
  });

  it('lead 为 0 时同样读到 since 为止，窗口不缺', async () => {
    const { memory } = memoryOf(upTo(20));
    const got = await readSince(memory, 's', { since: 5, lead: 0, keep: isUser });
    expect(got.lead).toEqual([]);
    expect(got.window).toHaveLength(16);
  });

  it('since 早于全部消息：读完就停，全部在窗口里，上文为空', async () => {
    const { memory, reads } = memoryOf(upTo(3));
    const got = await readSince(memory, 's', { since: 0, lead: 2, keep: isUser });
    expect(got.lead).toEqual([]);
    expect(contents(got.window)).toEqual(['#1', '#2', '#3']);
    expect(reads).toHaveBeenCalledTimes(1);
  });

  it('压缩归档过的也读得到', async () => {
    const { memory } = memoryOf(upTo(10), { archived: 6 });
    const got = await readSince(memory, 's', { since: 3, lead: 1, keep: isUser });
    expect(contents(got.lead)).toEqual(['#2']);
    expect(contents(got.window)).toEqual(['#3', '#4', '#5', '#6', '#7', '#8', '#9', '#10']);
  });

  it('没有 getFullHistory 时读活跃历史', async () => {
    const { memory } = memoryOf(upTo(10), { archived: 6, full: false });
    const got = await readSince(memory, 's', { since: 3, lead: 1, keep: isUser });
    expect(got.lead).toEqual([]);
    expect(contents(got.window)).toEqual(['#7', '#8', '#9', '#10']);
  });
});
