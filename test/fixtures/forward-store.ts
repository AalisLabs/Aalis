import type { MemoryService } from '../../packages/api-memory/src/index.js';
import type { ForwardConfig } from '../../packages/plugin-adapter-onebot/src/forward-expand.js';

export const summaryConfig: ForwardConfig = {
  enabled: true,
  maxDepth: 3,
  maxNodesPerLevel: 30,
  imageRecognitionConcurrency: 1,
  recognitionMaxItems: 0,
  summarize: true,
  summaryMaxChars: 600,
  summaryInputLimit: 0,
  attachmentMaxBytes: 1024,
};

export const textNode = (nickname: string, text: string) => ({
  type: 'node',
  data: { nickname, user_id: '1', content: [{ type: 'text', data: { text } }] },
});

/** 记收到过的转发的记忆替身：只有展开器用到的几个元数据方法 */
export function forwardMemory(): MemoryService {
  const rows = new Map<string, Record<string, unknown>>();
  return {
    getMetadata: async (_: string, key: string) => rows.get(key),
    saveMetadata: async (_: string, key: string, data: Record<string, unknown>) => void rows.set(key, data),
    listMetadata: async () => Array.from(rows, ([key, data]) => ({ key, data, updatedAt: Date.now() })),
  } as unknown as MemoryService;
}

/**
 * 交给合并转发展开器的存附件函数（expandForwards 的 store），给展开时不存转发里媒体的用例（没有可下载的媒体或缺少进程服务）：
 * 被调到说明用例搭错了，抛错
 */
export async function noForwardMedia(): Promise<string> {
  throw new Error('这个用例不存转发里的媒体');
}
