import { expect } from 'vitest';
import { estimateTextTokens } from '../../packages/api-llm/src/index.js';

/** 从头起照 next_offset 翻到底，交回各页的 key 那一项接起来的全部；每页都核对不是空的、放得进 maxTokens、写明的条数与给的一致 */
export async function readPages<T>(list: (offset: number) => Promise<string>, key: string, maxTokens: number) {
  const seen: T[] = [];
  let offset: number | undefined = 0;
  while (offset !== undefined) {
    const text = await list(offset);
    expect(estimateTextTokens(text)).toBeLessThanOrEqual(maxTokens);
    const page: Record<string, unknown> & { next_offset?: number } = JSON.parse(text);
    const items = page[key] as T[];
    expect(items).not.toHaveLength(0);
    expect(page.returned ?? page.count).toBe(items.length);
    expect(page.has_more).toBe(page.next_offset !== undefined);
    seen.push(...items);
    expect(page.next_offset ?? seen.length).toBe(seen.length);
    offset = page.next_offset;
  }
  return seen;
}
