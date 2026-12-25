import type { MemoryService, MetadataOp } from '../../packages/api-memory/src/index.js';
import { wrapMemory } from './wrap-memory.js';

/**
 * 写满 left 条元数据就报错的一层记忆，停过之后 stopped 为真。atomic 时一次提交全成或全不成，否则逐条落库、停在哪条算哪条；landed 时报错的
 * 那一次（逐条落库的是那一条）其实落了库；once 时只报一次错，之后照常写，否则一直报到用例把 left 放开
 */
export function stoppable(mem: MemoryService, atomic: boolean, { landed = false, once = false } = {}) {
  const budget = { left: Number.POSITIVE_INFINITY, written: 0, stopped: false };
  const commit = async (ops: readonly MetadataOp[]) => {
    if (ops.length === 0) throw new Error('没有要写的也提交了一次');
    for (const part of atomic ? [ops] : ops.map(op => [op])) {
      const stop = budget.left < part.length;
      if (!stop || landed) await mem.commitMetadata(part);
      if (stop) {
        budget.stopped = true;
        budget.left = once ? Number.POSITIVE_INFINITY : 0;
        throw new Error('存储出错');
      }
      budget.left -= part.length;
      budget.written += part.length;
    }
  };
  const handle = wrapMemory(mem, {
    commitMetadata: commit,
    saveMetadata: (namespace: string, key: string, data: Record<string, unknown>) =>
      commit([{ op: 'put', namespace, key, data }]),
    deleteMetadata: (namespace: string, key: string) => commit([{ op: 'del', namespace, key }]),
  });
  return { budget, handle };
}
