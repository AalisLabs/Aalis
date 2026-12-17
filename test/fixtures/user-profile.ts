import { expect, vi } from 'vitest';
import { silentLogger } from '../helpers/silent-logger.js';

export function profileLogger(level: 'warn' | 'info', messages: string[]) {
  const logger = silentLogger();
  logger.child = () => logger;
  logger[level] = (...args: unknown[]) => void messages.push(args.map(String).join(' '));
  return logger;
}

/** 模型替身收到指定次数的调用后，等内存写入落定。 */
export async function settle(chat: ReturnType<typeof vi.fn>, calls: number): Promise<void> {
  await vi.waitFor(() => expect(chat).toHaveBeenCalledTimes(calls));
  await new Promise(resolve => setImmediate(resolve));
}
