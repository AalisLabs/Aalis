import { expect, vi } from 'vitest';

/** 模型替身收到指定次数的调用后，等内存写入落定。 */
export async function settle(chat: ReturnType<typeof vi.fn>, calls: number): Promise<void> {
  await vi.waitFor(() => expect(chat).toHaveBeenCalledTimes(calls));
  await new Promise(resolve => setImmediate(resolve));
}
