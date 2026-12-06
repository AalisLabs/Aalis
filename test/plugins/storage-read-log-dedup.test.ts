import { mkdtempSync, realpathSync, rmSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import { type StorageService, storage as storageService } from '../../packages/api-storage/src/index.js';
import { App, type Logger } from '../../packages/core/src/index.js';
import storageLocal from '../../packages/plugin-storage-local/src/index.js';
import { provideHostPaths } from '../fixtures/host-paths.js';

// ════════════════════════════════════════════════════════════
// storage-local 读路径的 debug 日志去重：同一项一秒内只记一次，满一秒再记；一秒内记过的项再多，也不把还没满一秒的那几项忘掉。
// ════════════════════════════════════════════════════════════

describe('storage-local 读路径的 debug 日志去重', () => {
  let home: string;
  let app: App;
  let storage: StorageService;
  let lines: string[];

  beforeEach(async () => {
    vi.useFakeTimers({ toFake: ['Date'] });
    vi.setSystemTime(1_000_000);
    home = realpathSync(mkdtempSync(join(tmpdir(), 'zz-storage-log-')));
    lines = [];
    const logger: Logger = {
      debug: (message: string) => void lines.push(message),
      info() {},
      warn() {},
      error() {},
      child: () => logger,
    };
    app = new App({ logLevel: 'debug', logger });
    provideHostPaths(app, home);
    await app.plugin(storageLocal);
    storage = app.bind({ storage: storageService }).storage.use;
    for (let i = 0; i < 600; i++) writeFileSync(join(home, 'tmp', `f${i}.txt`), 'x');
  });

  afterEach(async () => {
    vi.useRealTimers();
    await app.stop();
    rmSync(home, { recursive: true, force: true });
  });

  const read = (i: number) => storage.readFile(`tmp:/f${i}.txt`, 'utf8');
  const logged = (i: number) => lines.filter(line => line.startsWith(`storage.read tmp:/f${i}.txt `)).length;

  it('同一项一秒内只记一次，满一秒再记', async () => {
    await read(0);
    await read(0);
    vi.setSystemTime(1_000_999);
    await read(0);
    expect(logged(0)).toBe(1);
    vi.setSystemTime(1_001_000);
    await read(0);
    expect(logged(0)).toBe(2);
  });

  it('一秒内记过的项超过上限：还没满一秒的照样不重记，满一秒的各自再记', async () => {
    for (let i = 0; i < 600; i++) await read(i);
    await read(0);
    await read(599);
    expect([logged(0), logged(599)]).toEqual([1, 1]);
    vi.setSystemTime(1_001_000);
    await read(0);
    await read(599);
    await read(0);
    expect([logged(0), logged(599)]).toEqual([2, 2]);
  });
});
