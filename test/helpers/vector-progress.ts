import type { MemoryService } from '../../packages/api-memory/src/index.js';

/** 向量记忆的待办：各会话的收录进度里还没对过的位置，或整个会话待删；没有待办的会话不列 */
export async function pending(memory: MemoryService) {
  const docs = await memory.listMetadata('memory-vector-progress');
  return docs.flatMap(({ data: { upTo, ...left } }) => (Object.keys(left).length > 0 ? [left] : []));
}
