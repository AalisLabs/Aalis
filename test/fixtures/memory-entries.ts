import type { Message } from '../../packages/schema-message/src/index.js';

/** 按时间顺序读取未归档的消息，带齐页尾同一毫秒的记录。 */
export function readEntriesOf(stored: readonly Message[]) {
  return async (_sessionId: string, { after, limit }: { after?: number; limit: number }) => {
    const later = stored
      .filter(m => after === undefined || (m.timestamp as number) > after)
      .sort((a, b) => (a.timestamp as number) - (b.timestamp as number));
    const last = later[limit - 1]?.timestamp;
    return later.filter((m, i) => i < limit || m.timestamp === last).map(message => ({ message, archived: false }));
  };
}
