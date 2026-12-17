import {
  existsSync,
  linkSync,
  mkdirSync,
  mkdtempSync,
  readFileSync,
  realpathSync,
  rmSync,
  symlinkSync,
  writeFileSync,
} from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { afterEach, beforeEach, describe, expect, it } from 'vitest';
import { type StorageService, storage as storageService } from '../../packages/api-storage/src/index.js';
import { App } from '../../packages/core/src/index.js';
import storageLocal from '../../packages/plugin-storage-local/src/index.js';
import { provideHostPaths } from '../fixtures/host-paths.js';
import { silentLogger } from '../helpers/silent-logger.js';

// ════════════════════════════════════════════════════════════
// storage-local 的宿主控制文件兜底：密钥文件读写都拒、主配置拒写，不管经哪个根进来。
// 工作区目录是指向别处的链接、根因此盖住了数据目录时，或硬链接、符号链接把它们带进别的根时，都挡得住；
// 删除、移动一个含控制文件的目录，或把这类目录的本地路径交给别的工具，同样拒绝。
// ════════════════════════════════════════════════════════════

describe('storage-local 宿主控制文件兜底', () => {
  let base: string;
  let home: string;
  let app: App;
  let storage: StorageService;

  beforeEach(async () => {
    base = realpathSync(mkdtempSync(join(tmpdir(), 'aalis-guard-')));
    home = join(base, 'home');
    mkdirSync(home);
    writeFileSync(join(home, 'secrets.yaml'), 'key: SECRET-VALUE\n');
    writeFileSync(join(home, 'aalis.config.yaml'), 'logLevel: info\n');
    // 工作区目录是指向数据目录上级的链接：workspace 根盖住了整个数据目录
    symlinkSync(base, join(home, 'workspace'));
    app = new App({ logger: silentLogger() });
    provideHostPaths(app, home);
    await app.plugins.register(storageLocal);
    storage = app.bind({ storage: storageService }).storage.use;
  });

  afterEach(async () => {
    await app.stop();
    rmSync(base, { recursive: true, force: true });
  });

  it('读密钥文件被拒（读全文、区间读、流式读、交出本地路径都算）', async () => {
    const denied = '不能经存储读取宿主的密钥文件（只经宿主读写）';
    await expect(storage.readFile('workspace:/home/secrets.yaml', 'utf-8')).rejects.toThrow(denied);
    await expect(storage.readFileRange?.('workspace:/home/secrets.yaml', 0, 5)).rejects.toThrow(denied);
    await expect(storage.createReadStream('workspace:/home/secrets.yaml')).rejects.toThrow(denied);
    await expect(storage.resolveLocalPath?.('workspace:/home/secrets.yaml')).rejects.toThrow(denied);
  });

  it('主配置可以读、不能写；密钥文件也不能写', async () => {
    expect(await storage.readFile('workspace:/home/aalis.config.yaml', 'utf-8')).toBe('logLevel: info\n');
    await expect(storage.writeFile('workspace:/home/aalis.config.yaml', 'x')).rejects.toThrow(
      '不能经存储修改宿主的主配置（只经宿主修改）',
    );
    await expect(storage.writeFile('workspace:/home/secrets.yaml', 'x')).rejects.toThrow(
      '不能经存储修改宿主的密钥文件（只经宿主读写）',
    );
    expect(readFileSync(join(home, 'aalis.config.yaml'), 'utf-8')).toBe('logLevel: info\n');
    expect(readFileSync(join(home, 'secrets.yaml'), 'utf-8')).toBe('key: SECRET-VALUE\n');
  });

  it('硬链接到别的根里照样认得出来（按 dev 与 ino 比）', async () => {
    linkSync(join(home, 'secrets.yaml'), join(home, 'tmp', 'leak.txt'));
    await expect(storage.readFile('tmp:/leak.txt', 'utf-8')).rejects.toThrow('密钥文件');
  });

  it('符号链接指过去照样拒绝', async () => {
    symlinkSync(join(home, 'secrets.yaml'), join(base, 'link.txt'));
    await expect(storage.readFile('workspace:/link.txt', 'utf-8')).rejects.toThrow('密钥文件');
  });

  it('改名、移动、删除控制文件都拒绝', async () => {
    await expect(storage.rename('workspace:/home/secrets.yaml', 'x.yaml')).rejects.toThrow('密钥文件');
    await expect(storage.move('workspace:/home/aalis.config.yaml', 'workspace:/home/old.yaml')).rejects.toThrow(
      '主配置',
    );
    await expect(storage.delete('workspace:/home/secrets.yaml')).rejects.toThrow('密钥文件');
  });

  it('删除、移动、改名含控制文件的目录，或以写、删的方式交出它的本地路径，都按子树拒绝', async () => {
    await expect(storage.delete('workspace:/home')).rejects.toThrow('目录里有宿主的密钥文件或主配置');
    await expect(storage.move('workspace:/home', 'workspace:/moved')).rejects.toThrow('目录里有宿主的密钥文件或主配置');
    await expect(storage.rename('workspace:/home', 'renamed')).rejects.toThrow('目录里有宿主的密钥文件或主配置');
    await expect(storage.resolveLocalPath?.('workspace:/home', 'write')).rejects.toThrow(
      '目录里有宿主的密钥文件或主配置',
    );
    await expect(storage.resolveLocalPath?.('workspace:/', 'delete')).rejects.toThrow('目录里有宿主的密钥文件或主配置');
  });

  it('以读的方式交出目录不查子树：数据目录的上级目录照样能当命令的工作目录（挡命令读文件是沙箱的事）', async () => {
    expect(await storage.resolveLocalPath?.('workspace:/')).toBe(base);
    expect(await storage.resolveLocalPath?.('workspace:/home')).toBe(home);
  });

  it.skipIf(process.platform !== 'darwin' || !existsSync('/System/Volumes/Data/private'))(
    '经 macOS 的 firmlink（同一个目录的另一条路径）删数据目录也拒绝：子树按目录身份比',
    async () => {
      // 工作区链接改指数据目录上级经 firmlink 的那条路径
      rmSync(join(home, 'workspace'));
      symlinkSync(`/System/Volumes/Data${base}`, join(home, 'workspace'));
      const other = new App({ logger: silentLogger() });
      provideHostPaths(other, home);
      await other.plugins.register(storageLocal);
      try {
        const alias = other.bind({ storage: storageService }).storage.use;
        await expect(alias.delete('workspace:/home')).rejects.toThrow('目录里有宿主的密钥文件或主配置');
        expect(existsSync(join(home, 'secrets.yaml'))).toBe(true);
      } finally {
        await other.stop();
      }
    },
  );

  it('密钥文件不在时：大小写不同的同名文件、它下面的路径也不许建', async () => {
    rmSync(join(home, 'secrets.yaml'));
    await expect(storage.writeFile('workspace:/home/Secrets.yaml', 'x')).rejects.toThrow('密钥文件');
    await expect(storage.writeFile('workspace:/home/secrets.yaml/x', 'x')).rejects.toThrow('密钥文件');
    await expect(storage.mkdir('workspace:/home/secrets.yaml')).rejects.toThrow('密钥文件');
  });

  it('控制文件不在时：按文件系统的规则折叠后同名的写法（ſ、ﬁ）也不许建', async () => {
    rmSync(join(home, 'secrets.yaml'));
    rmSync(join(home, 'aalis.config.yaml'));
    await expect(storage.writeFile('workspace:/home/ſecrets.yaml', 'x')).rejects.toThrow('密钥文件');
    await expect(storage.writeFile('workspace:/home/aalis.conﬁg.yaml', 'x')).rejects.toThrow('主配置');
    await expect(storage.writeFile('workspace:/home/aaliſ.config.yaml', 'x')).rejects.toThrow('主配置');
  });

  it('密钥文件不在时，往它的位置写也拒（按真实路径比）', async () => {
    rmSync(join(home, 'secrets.yaml'));
    await expect(storage.writeFile('workspace:/home/secrets.yaml', 'x')).rejects.toThrow('密钥文件');
  });

  it('列目录、stat 照常；不含控制文件的目录照常交出、删除', async () => {
    const listed = await storage.list('workspace:/home');
    expect(listed.entries.map(e => e.name)).toContain('secrets.yaml');
    expect((await storage.stat('workspace:/home/secrets.yaml')).size).toBeGreaterThan(0);
    await storage.writeFile('tmp:/a.txt', 'ok');
    expect(await storage.resolveLocalPath?.('tmp:/')).toBe(join(home, 'tmp'));
    await storage.delete('tmp:/a.txt');
  });
});
