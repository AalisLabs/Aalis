import { onTestFinished } from 'vitest';
import { memory } from '../../packages/api-memory/src/index.js';
import { App } from '../../packages/core/src/index.js';
import memoryInMemory from '../../packages/plugin-memory-inmemory/src/index.js';
import { RelationService } from '../../packages/plugin-user-relation/src/service.js';
import { RelationStore } from '../../packages/plugin-user-relation/src/store.js';
import { silentLogger } from '../helpers/silent-logger.js';

export async function makeStore() {
  const app = new App({ logger: silentLogger() });
  onTestFinished(() => app.stop());
  await app.plugins.register(memoryInMemory);
  if (app.plugins.getPlugin(memoryInMemory.name)?.state !== 'active') throw new Error('memory 插件未激活');
  const mem = app.bind({ memory }).memory.use;
  return { app, mem, store: new RelationStore(mem) };
}

export async function makeService() {
  const ctx = await makeStore();
  return { ...ctx, service: new RelationService(ctx.store) };
}
