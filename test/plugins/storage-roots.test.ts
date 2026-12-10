import { mkdirSync, mkdtempSync, realpathSync, rmSync, symlinkSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { afterEach, beforeEach, describe, expect, it } from 'vitest';
import { type CheckResult, type CheckSpec, doctor } from '../../packages/api-doctor/src/index.js';
import { STORAGE_ROOTS, type StorageService, storage as storageService } from '../../packages/api-storage/src/index.js';
import { App, type Logger, provide, services } from '../../packages/core/src/index.js';
import storageLocal from '../../packages/plugin-storage-local/src/index.js';
import { provideHostPaths } from '../fixtures/host-paths.js';
import { pluginsSettled } from '../helpers/plugins-settled.js';

// ════════════════════════════════════════════════════════════
// storage-local 的根表是固定的（api-storage 的 STORAGE_ROOTS）：位置都由本插件定，在宿主给的数据目录下，logs 取宿主的日志
// 目录；没有根的配置，配置文档里留着的 roots 不认。有一个根的目录建不出来就激活失败。logs 只读，其余可读、可写、可删。
// 诊断探测可写的各根。
// ════════════════════════════════════════════════════════════

const LAYOUT: Record<string, string> = {
  data: 'state',
  pluginData: 'state/plugins',
  tmp: 'tmp',
  cache: 'cache',
  places: 'places',
  logs: 'logs',
  self: 'self',
  workspace: 'workspace',
  attachments: 'attachments',
};

const silent: Logger = { debug() {}, info() {}, warn() {}, error() {}, child: () => silent };

describe('storage-local 的固定根表', () => {
  let home: string;
  let app: App;
  let storage: StorageService;
  let checks: CheckSpec[];

  beforeEach(() => {
    home = realpathSync(mkdtempSync(join(tmpdir(), 'zz-storage-roots-')));
    app = new App({ logger: silent });
    provideHostPaths(app, home);
    checks = [];
    app.bind({ provide }).provide.use(doctor, {
      registerCheck: (spec: CheckSpec) => {
        checks.push(spec);
        return () => {};
      },
    } as never);
  });

  afterEach(async () => {
    await app.stop();
    rmSync(home, { recursive: true, force: true });
  });

  async function start(config: Record<string, unknown> = {}) {
    await app.plugins.register(storageLocal, config);
    storage = app.bind({ storage: storageService }).storage.use;
  }

  it('根表就是契约的固定集合，各根映射到数据目录布局里的对应目录', async () => {
    await start();
    expect([...STORAGE_ROOTS].sort()).toEqual(Object.keys(LAYOUT).sort());
    for (const [name, rel] of Object.entries(LAYOUT)) {
      expect(await storage.resolveLocalPath?.(`${name}:/`), name).toBe(join(home, rel));
    }
  });

  it('配置文档里留着的 roots 不认：workspace 仍在数据目录下，自己加的根不存在', async () => {
    const elsewhere = join(home, 'zz-elsewhere');
    await start({
      roots: [
        { name: 'workspace', path: elsewhere, readable: true, writable: true },
        { name: 'host', path: '/', readable: true },
      ],
    });
    expect(await storage.resolveLocalPath?.('workspace:/')).toBe(join(home, 'workspace'));
    expect(() => storage.stat('host:/etc')).toThrow(/^未知存储根：host/);
  });

  it('有一个根的目录建不出来：激活失败，不登记 storage', async () => {
    // workspace 的位置被一个同名文件占着
    writeFileSync(join(home, 'workspace'), 'x');
    await app.plugins.register(storageLocal);
    await pluginsSettled(app);
    expect(app.plugins.getPlugin(storageLocal.name)?.state).toBe('error');
    expect(app.bind({ services }).services.use.get(storageService)).toBeUndefined();
  });

  it('logs 只读：写、建目录、改名、移动、删与按写解析都拒；其余各根可写可删', async () => {
    await start();
    mkdirSync(join(home, 'logs'), { recursive: true });
    writeFileSync(join(home, 'logs', 'a.log'), 'x');
    expect(await storage.readFile('logs:/a.log', 'utf8')).toBe('x');
    for (const attempt of [
      () => storage.writeFile('logs:/b.log', 'x'),
      () => storage.mkdir('logs:/d'),
      () => storage.rename('logs:/a.log', 'c.log'),
      () => storage.move('logs:/a.log', 'logs:/c.log'),
      () => storage.delete('logs:/a.log'),
      async () => storage.resolveLocalPath?.('logs:/a.log', 'write'),
    ]) {
      await expect(attempt()).rejects.toThrow('存储根 logs 只读');
    }
    for (const name of STORAGE_ROOTS.filter(name => name !== 'logs')) {
      await storage.writeFile(`${name}:/zz.txt`, 'x');
      await storage.delete(`${name}:/zz.txt`);
    }
  });

  it('诊断：探测除 logs 以外的各根，可写的报 ok', async () => {
    await start();
    expect(checks.map(check => check.id)).toEqual(['storage.roots']);
    const results = (await checks[0].run()) as CheckResult[];
    expect(results.map(result => [result.id, result.level])).toEqual(
      STORAGE_ROOTS.filter(name => name !== 'logs').map(name => [`storage.roots.${name}`, 'ok']),
    );
  });

  it('列目录：根内的链接按指到的东西列出，指到根外的与断掉的不列', async () => {
    await start();
    const ws = join(home, 'workspace');
    mkdirSync(join(ws, 'dir'));
    writeFileSync(join(ws, 'a.txt'), 'aaa');
    mkdirSync(join(home, 'zz-outside'));
    writeFileSync(join(home, 'zz-outside', 'x.txt'), 'x');
    symlinkSync(join(ws, 'a.txt'), join(ws, 'to-file'));
    symlinkSync('dir', join(ws, 'to-dir'));
    symlinkSync(join(home, 'zz-outside'), join(ws, 'out-dir'));
    symlinkSync(join(home, 'zz-outside', 'x.txt'), join(ws, 'out-file'));
    symlinkSync(join(ws, 'gone'), join(ws, 'broken'));
    symlinkSync('../a.txt', join(ws, 'dir', 'up'));
    symlinkSync('../../zz-outside', join(ws, 'dir', 'escape'));
    const rows = async (uri: string) =>
      (await storage.list(uri)).entries.map(entry => [entry.uri, entry.isDirectory, entry.size]);
    expect(await rows('workspace:/')).toEqual([
      ['workspace:/dir', true, 0],
      ['workspace:/to-dir', true, 0],
      ['workspace:/a.txt', false, 3],
      ['workspace:/to-file', false, 3],
    ]);
    expect(await rows('workspace:/to-dir')).toEqual([['workspace:/to-dir/up', false, 3]]);
  });
});
