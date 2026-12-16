import type { EventMap, events } from '../../packages/api-events/src/index.js';
import type { memory } from '../../packages/api-memory/src/index.js';
import type { BoundOf } from '../../packages/core/src/index.js';

/** 模拟存档先写历史、再发写入通知与入站定稿通知。 */
export async function writeArchive(
  host: BoundOf<{ events: typeof events; memory: typeof memory }>,
  data: EventMap['message-archive:written'][0] | EventMap['inbound:message:archived'][0],
) {
  const { sessionId } = data;
  const inbound = 'archivedMessage' in data;
  const message = inbound ? data.archivedMessage : data.message;
  await host.memory.use.saveMessage(sessionId, message);
  await host.events.use.emit('message-archive:written', { sessionId, message });
  if (inbound) await host.events.use.emit('inbound:message:archived', data);
}
