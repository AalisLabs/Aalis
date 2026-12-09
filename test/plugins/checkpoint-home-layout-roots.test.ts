import { existsSync, mkdirSync, mkdtempSync, readFileSync, realpathSync, rmSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { afterEach, beforeEach, describe, expect, it } from 'vitest';
import { checkpoint } from '../../packages/api-checkpoint/src/index.js';
import { type StorageService, storage as storageService } from '../../packages/api-storage/src/index.js';
import { App } from '../../packages/core/src/index.js';
import checkpointPlugin from '../../packages/plugin-checkpoint/src/index.js';
import type { CheckpointServiceImpl } from '../../packages/plugin-checkpoint/src/service.js';
import memoryInMemoryPlugin from '../../packages/plugin-memory-inmemory/src/index.js';
import storageLocalPlugin from '../../packages/plugin-storage-local/src/index.js';
import { provideHostPaths } from '../fixtures/host-paths.js';
import { registerHubs } from '../fixtures/hubs.js';
import { fullCredential, storageDirsIn } from '../fixtures/reach.js';
import { silentLogger } from '../helpers/silent-logger.js';

// ════════════════════════════════════════════════════════════
// checkpoint × 真的数据目录布局：经本机文件视图写数据目录的 tmp 下（各会话的临时区）的不记，清理不经检查点，记了回滚只会报
// 找不到；tmp 的真实路径由插件激活时经存储取。项目目录里的照常记录。经存储地址写的（技能、人设、插件状态）不交检查点：任何会话
// 都能经工具写技能与人设，写入没有会话归属，记进正在进行的回合会被那一轮的回滚误撤。
// ════════════════════════════════════════════════════════════

describe('checkpoint × 数据目录布局', () => {
  let base: string;
  let tmp: string;
  let project: string;
  let app: App;
  let storage: StorageService;
  let svc: CheckpointServiceImpl;

  beforeEach(async () => {
    // 本机文件视图交回真实路径：临时目录先取真实路径（macOS 上经 /var 的符号链接）
    base = realpathSync(mkdtempSync(join(tmpdir(), 'aalis-cp-layout-')));
    project = join(base, 'proj');
    mkdirSync(project);
    app = new App({ logger: silentLogger() });
    await registerHubs(app);
    provideHostPaths(app, join(base, 'data'));
    tmp = storageDirsIn(join(base, 'data')).tmp;
    await app.plugins.register(storageLocalPlugin, {});
    await app.plugins.register(memoryInMemoryPlugin);
    await app.plugins.register(checkpointPlugin, { rootDir: 'data:/checkpoints', keepSessions: 0 });
    const host = app.bind({ storage: storageService, checkpoint });
    storage = host.storage.use;
    svc = host.checkpoint.use as CheckpointServiceImpl;
  });

  afterEach(async () => {
    await app.stop();
    rmSync(base, { recursive: true, force: true });
  });

  it('写数据目录 tmp 下的、随后清掉它们与经存储地址写的都不记，回滚不动它们；同一轮写项目目录里的照常回滚', async () => {
    const credential = fullCredential();
    const files = storage.local!(credential);
    await svc.runTurn('turn-s1', 's1', async () => {
      await files.writeFile(join(project, 'note.txt'), 'w');
      await files.writeFile(join(tmp, 'sessions', 'x', 'main.py'), 'print(1)');
      await files.delete(join(tmp, 'sessions', 'x')); // 回合结束前清理
      await files.writeFile(join(tmp, 'keep.txt'), 't');
      await storage.writeFile('self:/skills/demo/SKILL.md', 'skill');
    });

    const manifest = await svc.getManifest('s1', 'turn-s1');
    expect(manifest?.files.map(f => f.path)).toEqual([join(project, 'note.txt')]);

    const rolled = await svc.rollback('s1', 'turn-s1', 'code', credential);
    expect(rolled, JSON.stringify(rolled)).toMatchObject({ ok: true, errors: [] });
    expect(existsSync(join(project, 'note.txt'))).toBe(false);
    expect(readFileSync(join(tmp, 'keep.txt'), 'utf-8')).toBe('t');
    expect(await storage.readFile('self:/skills/demo/SKILL.md', 'utf-8')).toBe('skill');
  });
});
