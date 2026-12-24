import type { Message } from '../../packages/schema-message/src/index.js';

/**
 * 只实现会话管理与清空历史用到的方法、读历史用的 getFullHistory 与 getMessagesBySessionRange（历史恒为空）的假 memory，元数据按命名空间分开存。initial 预置会话表，places 预置场所记录；
 * 测试从 meta（会话表）与 places 读落盘结果。存与读都拷一份，与真后端一样不和会话管理手上的对象共用：之后在内存里的改动
 * 不经落盘就不会出现在 meta 里，漏了落盘的用例才会红。
 */
export function fakeMemory(
  initial: Record<string, Record<string, unknown>> = {},
  places: Record<string, Record<string, unknown>> = {},
) {
  const namespaces = new Map<string, Map<string, Record<string, unknown>>>();
  const table = (namespace: string, seed?: typeof initial) => {
    const existing = namespaces.get(namespace);
    if (existing) return existing;
    const created = new Map(Object.entries(seed ?? {}));
    namespaces.set(namespace, created);
    return created;
  };
  return {
    meta: table('sessions', initial),
    places: table('places', places),
    listMetadata: async (namespace: string) =>
      [...table(namespace)].map(([key, data]) => ({ key, data: structuredClone(data) })),
    listMetadataKeys: async (namespace: string) => [...table(namespace).keys()],
    commitMetadata: async (
      ops: ReadonlyArray<{ op: string; namespace: string; key: string; data?: Record<string, unknown> }>,
    ) => {
      for (const o of ops) {
        if (o.op === 'put' && o.data) table(o.namespace).set(o.key, structuredClone(o.data));
        else if (o.op === 'del') table(o.namespace).delete(o.key);
      }
    },
    deleteMetadata: async (namespace: string, key: string) => void table(namespace).delete(key),
    getHistory: async (_sessionId: string): Promise<Message[]> => [],
    getFullHistory: async (_sessionId: string): Promise<Message[]> => [],
    getMessagesBySessionRange: async (_sessionId: string): Promise<Message[]> => [],
    clearSession: async (_sessionId: string) => {},
  };
}
