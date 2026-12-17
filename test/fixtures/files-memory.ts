import { mkdtempSync, rmSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { onTestFinished } from 'vitest';
import { type MemoryService, memory } from '../../packages/api-memory/src/index.js';
import { type StorageService, storage } from '../../packages/api-storage/src/index.js';
import { App, type Logger, provide, services } from '../../packages/core/src/index.js';
import memoryFiles from '../../packages/plugin-memory-files/src/index.js';
import { silentLogger } from '../helpers/silent-logger.js';

/**
 * 经插件开一份文件记忆：存储把任何地址都解析到新建的临时目录（zz- 开头），文件都落在它下面。stop 关掉应用、删掉目录；没开成时
 * 当场关掉、删掉再报错。
 * 给了 logger 时应用用它（插件的日志经它的 child），没给时不写日志
 */
export async function openFilesMemory(
  config: Record<string, unknown> = {},
  logger: Logger = silentLogger(),
): Promise<{ mem: MemoryService; dir: string; app: App; stop: () => Promise<void> }> {
  const dir = mkdtempSync(join(tmpdir(), 'zz-memory-files-'));
  const app = new App({ logger });
  app.bind({ provide }).provide.use(storage, { resolveLocalPath: async () => dir } as unknown as StorageService);
  const stop = async () => {
    await app.stop();
    rmSync(dir, { recursive: true, force: true });
  };
  await app.plugins.register(memoryFiles, config);
  const mem = app.bind({ services }).services.use.get(memory);
  if (!mem) {
    await stop();
    throw new Error('memory 服务未就绪');
  }
  return { mem, dir, app, stop };
}

/** 为当前用例开一份文件记忆，用例结束时关掉 */
export async function openForTest(config?: Record<string, unknown>) {
  const opened = await openFilesMemory(config);
  onTestFinished(opened.stop);
  return opened;
}
