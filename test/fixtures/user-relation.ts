import { onTestFinished } from 'vitest';
import { memory } from '../../packages/api-memory/src/index.js';
import { App, type Logger } from '../../packages/core/src/index.js';
import memoryInMemory from '../../packages/plugin-memory-inmemory/src/index.js';
import type { RelationExtractor } from '../../packages/plugin-user-relation/src/extractor.js';
import { RelationService } from '../../packages/plugin-user-relation/src/service.js';
import { RelationStore } from '../../packages/plugin-user-relation/src/store.js';
import type { EvidenceRef } from '../../packages/plugin-user-relation/src/types.js';
import { silentLogger } from '../helpers/silent-logger.js';
import { fixedRef } from './service-ref.js';

export const ev = (overrides: Partial<EvidenceRef> = {}): EvidenceRef => ({
  sessionId: 'sess1',
  messageIds: ['m1'],
  quote: 'hello',
  extractedAt: Date.now(),
  ...overrides,
});

/** 取本次图操作选中的记忆服务，直接提取会话的全部历史。 */
export function extractNow(extractor: RelationExtractor, sessionId: string): Promise<boolean> {
  const target = extractor as unknown as {
    service: RelationService;
    extractWindow: RelationExtractor['extractWindow'];
  };
  return target.service.withGraph(memory => target.extractWindow(memory, sessionId, 0, Number.POSITIVE_INFINITY));
}

export async function makeStore() {
  const app = new App({ logger: silentLogger() });
  onTestFinished(() => app.stop());
  await app.plugins.register(memoryInMemory);
  if (app.plugins.getPlugin(memoryInMemory.name)?.state !== 'active') throw new Error('memory 插件未激活');
  const mem = app.bind({ memory }).memory.use;
  return { app, mem, store: new RelationStore(fixedRef(mem), silentLogger()) };
}

export async function makeService(logger: Logger = silentLogger()) {
  const ctx = await makeStore();
  return { ...ctx, service: new RelationService(ctx.store, logger) };
}
