import { existsSync, mkdtempSync, rmSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { afterEach, beforeEach, describe, expect, it } from 'vitest';
import { type StorageService, storage as storageService } from '../../packages/api-storage/src/index.js';
import { App } from '../../packages/core/src/index.js';
import storageLocal from '../../packages/plugin-storage-local/src/index.js';
import { provideHostPaths } from '../fixtures/host-paths.js';
import { silentLogger } from '../helpers/silent-logger.js';

// ════════════════════════════════════════════════════════════
// 存储地址的 mkdir（真实磁盘）：递归建目录，已存在时照常交回，约束在存储根内。
// ════════════════════════════════════════════════════════════

describe('storage.mkdir (真 fs)', () => {
  let base: string;
  let ws: string;
  let app: App;
  let storage: StorageService;

  beforeEach(async () => {
    base = mkdtempSync(join(tmpdir(), 'aalis-mkdir-'));
    ws = join(base, 'workspace');
    app = new App({ logger: silentLogger() });
    provideHostPaths(app, base);
    await app.plugins.register(storageLocal);
    // 停在 pending 会让「没有提供者」看起来像路由出错，先把激活闸的结果钉死
    expect(app.plugins.getPlugin(storageLocal.name)?.state, 'storage-local 未激活').toBe('active');
    storage = app.bind({ storage: storageService }).storage.use;
  });

  afterEach(async () => {
    await app.stop();
    rmSync(base, { recursive: true, force: true });
  });

  it('mkdir：递归建目录 + 幂等（已存在无错）', async () => {
    const r = await storage.mkdir('workspace:/笔记/2026（草稿）');
    expect(r).toBe('workspace:/笔记/2026（草稿）');
    expect(existsSync(join(ws, '笔记', '2026（草稿）'))).toBe(true); // 递归建父目录
    await expect(storage.mkdir('workspace:/笔记/2026（草稿）')).resolves.toBe('workspace:/笔记/2026（草稿）'); // 幂等
  });

  it('mkdir：.. 逃逸 → 拒绝（不在根外建目录）', async () => {
    await expect(storage.mkdir('workspace:/../escape')).rejects.toThrow();
    expect(existsSync(join(base, 'escape'))).toBe(false);
  });
});
