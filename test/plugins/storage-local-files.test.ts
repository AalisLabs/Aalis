import { execFileSync } from 'node:child_process';
import {
  chmodSync,
  closeSync,
  constants,
  existsSync,
  mkdirSync,
  mkdtempSync,
  openSync,
  readFileSync,
  realpathSync,
  rmSync,
  statSync,
  symlinkSync,
  writeFileSync,
} from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { afterEach, beforeEach, describe, expect, it } from 'vitest';
import { checkpoint } from '../../packages/api-checkpoint/src/index.js';
import {
  type AccessTier,
  type ProtectedLists,
  type ReachCredential,
  type ReachInput,
  resolveReach,
} from '../../packages/api-reach/src/index.js';
import { type StorageService, storage as storageService } from '../../packages/api-storage/src/index.js';
import { App, provide } from '../../packages/core/src/index.js';
import { issueCredential } from '../../packages/plugin-reach/src/credential.js';
import type { ReachPaths } from '../../packages/plugin-reach/src/guards.js';
import { realOf } from '../../packages/plugin-reach/src/host-dirs.js';
import storageLocal from '../../packages/plugin-storage-local/src/index.js';
import { provideHostPaths } from '../fixtures/host-paths.js';
import { LIMITS, listsOf, storageDirsIn } from '../fixtures/reach.js';
import { within } from '../helpers/settling.js';
import { silentLogger } from '../helpers/silent-logger.js';

// ════════════════════════════════════════════════════════════
// 本机文件视图：按一张触及凭据读写本机的真实路径。每次操作按凭据此刻的判定再核一次（批过的一次性目标也认），判定之后
// 换成链接的照样拦；列目录不带出读不得的；移动两端与删除按整个换掉判；密钥与主配置按身份照旧拦。经视图的改动交检查点，
// 按真实路径；存储地址的写入不交。
// ════════════════════════════════════════════════════════════

/** 临时目录的原写法（macOS 上经 /var 的符号链接）与真实路径 */
let raw: string;
let base: string;
let data: string;
let user: string;
let project: string;
let outside: string;
let plugins: string;
let app: App;
let paths: ReachPaths;
/** 安装集外加载的插件目录 plugins/zz-ext 在只有写要批的路径里（Aalis 的程序） */
let lists: ProtectedLists;
let storage: StorageService;
/** 检查点替身收到的改动：路径、操作、移动的目标 */
let mutations: Array<[string, string, string?]>;

beforeEach(async () => {
  raw = mkdtempSync(join(tmpdir(), 'aalis-local-files-'));
  base = realpathSync(raw);
  data = join(base, 'data');
  user = join(base, 'u');
  project = join(user, 'proj');
  outside = join(user, 'elsewhere');
  plugins = join(base, 'plugins');
  for (const dir of [data, project, outside, join(plugins, 'zz-ext')]) mkdirSync(dir, { recursive: true });
  writeFileSync(join(data, 'secrets.yaml'), 'key: SECRET\n');
  app = new App({ logger: silentLogger() });
  paths = { ...provideHostPaths(app, data), ...storageDirsIn(data) };
  lists = await listsOf({
    paths,
    userHome: user,
    platform: process.platform,
    form: 'source',
    codeDirs: [join(plugins, 'zz-ext')],
  });
  mutations = [];
  app.bind({ provide }).provide.use(checkpoint, {
    async beforeMutate(path: string, op: string, _load: unknown, toPath?: string) {
      mutations.push(toPath === undefined ? [path, op] : [path, op, toPath]);
    },
  } as never);
  await app.plugins.register(storageLocal, {});
  storage = app.bind({ storage: storageService }).storage.use;
});

afterEach(async () => {
  await app.stop();
  rmSync(base, { recursive: true, force: true });
});

/** 读完一个流 */
async function text(stream: NodeJS.ReadableStream): Promise<string> {
  let out = '';
  for await (const chunk of stream) out += String(chunk);
  return out;
}

/** 项目工作区的一张凭据：附加目录 extraRoots */
function credentialOf(tier: AccessTier, input: Partial<ReachInput> = {}): ReachCredential {
  return issueCredential(
    () =>
      resolveReach({
        tier,
        onBoundary: 'ask',
        commandNetwork: 'tier',
        place: { home: project },
        extraRoots: [],
        gitDirs: [],
        sessionTmp: join(paths.tmp, 'sessions', 'x'),
        proxy: { unavailable: '<不联网>' },
        sharedReadRoots: [],
        limits: LIMITS,
        lists,
        ...input,
      }),
    {
      userHome: user,
      instancePrefix: 'AALIS_',
      owner: true,
      baseEnv: async () => ({}),
      canonical: path => realOf(path, process.platform),
      noSandbox: () => undefined,
    },
  );
}

describe('本机文件视图', () => {
  it('不带品牌符号的凭据开不了', () => {
    expect(() => storage.local?.({ ...credentialOf('workspace') } as ReachCredential)).toThrow(/凭据/);
  });

  it('围栏里照常读写，交回与结果里的路径是真实路径；相对路径拒', async () => {
    const files = storage.local!(credentialOf('isolated'));
    expect(await files.writeFile(join(raw, 'u', 'proj', 'a.md'), 'hello')).toBe(join(project, 'a.md'));
    expect(readFileSync(join(project, 'a.md'), 'utf8')).toBe('hello');
    expect(await files.readFile(join(project, 'a.md'), 'utf8')).toBe('hello');
    expect(await text(await files.createReadStream(join(project, 'a.md')))).toBe('hello');
    expect(await files.mkdir(join(raw, 'u', 'proj', 'd'))).toBe(join(project, 'd'));
    expect(await files.move(join(raw, 'u', 'proj', 'a.md'), join(raw, 'u', 'proj', 'd', 'b.md'))).toEqual({
      from: join(project, 'a.md'),
      to: join(project, 'd', 'b.md'),
    });
    expect(await files.stat(join(project, 'd', 'b.md'))).toMatchObject({
      name: 'b.md',
      path: join(project, 'd', 'b.md'),
      isDirectory: false,
      size: 5,
    });
    expect(await files.delete(join(raw, 'u', 'proj', 'd', 'b.md'))).toBe(join(project, 'd', 'b.md'));
    await expect(files.readFile('a.md')).rejects.toThrow(/绝对路径/);
  });

  // 命名管道打开时要等写入方，等不到就一直挂着
  it.skipIf(process.platform === 'win32')('只读普通文件：目录、命名管道拒读，不打开', async () => {
    const files = storage.local!(credentialOf('isolated'));
    const fifo = join(project, 'pipe');
    execFileSync('mkfifo', [fifo]);
    try {
      const notRegular = '不是普通文件（命名管道、设备等），不读';
      await expect(within(files.readFile(fifo), 2000)).rejects.toThrow(notRegular);
      await expect(within(files.createReadStream(fifo), 2000)).rejects.toThrow(notRegular);
      await expect(files.readFile(project)).rejects.toThrow('不能读取目录');
      await expect(files.createReadStream(project)).rejects.toThrow('不能读取目录');
    } finally {
      // 打开了它、等着写入方的读端：开一次写端放开它（没人等时打开报错，不管）
      try {
        closeSync(openSync(fifo, constants.O_WRONLY | constants.O_NONBLOCK));
      } catch {}
    }
  });

  it('此刻判不行的拒，批过的一次性目标认', async () => {
    writeFileSync(join(outside, 'x.txt'), 'out');
    const credential = credentialOf('isolated');
    const files = storage.local!(credential);
    await expect(files.readFile(join(outside, 'x.txt'))).rejects.toThrow(join(outside, 'x.txt'));
    await expect(files.writeFile(join(outside, 'y.txt'), 'y')).rejects.toThrow(join(outside, 'y.txt'));
    await expect(files.mkdir(join(outside, 'd'))).rejects.toThrow(join(outside, 'd'));
    mkdirSync(join(outside, 'e'));
    await expect(files.rmdir(join(outside, 'e'))).rejects.toThrow(join(outside, 'e'));
    expect(existsSync(join(outside, 'e'))).toBe(true);
    writeFileSync(join(project, 'm.txt'), 'm');
    await expect(files.move(join(project, 'm.txt'), join(outside, 'm.txt'))).rejects.toThrow(join(outside, 'm.txt'));
    expect(existsSync(join(outside, 'd')) || existsSync(join(outside, 'm.txt'))).toBe(false);
    await credential.require([{ effect: 'read', path: join(outside, 'x.txt') }], async () => ({ ok: true }));
    expect(await files.readFile(join(outside, 'x.txt'), 'utf8')).toBe('out');
  });

  it('判定之后换成链接的照样拦：读按跟随链接后的真实路径再核；写的目标是链接拒；父目录经链接指到围栏外的拒', async () => {
    writeFileSync(join(outside, 'secret.txt'), 'S');
    symlinkSync(join(outside, 'secret.txt'), join(project, 'link.txt'));
    symlinkSync(outside, join(project, 'out'));
    const files = storage.local!(credentialOf('isolated'));
    await expect(files.readFile(join(project, 'link.txt'))).rejects.toThrow(join(outside, 'secret.txt'));
    await expect(files.writeFile(join(project, 'link.txt'), 'w')).rejects.toThrow(/链接/);
    await expect(files.writeFile(join(project, 'out', 'new.txt'), 'w')).rejects.toThrow(join(outside, 'new.txt'));
    expect(readFileSync(join(outside, 'secret.txt'), 'utf8')).toBe('S');
  });

  it('列目录不带出读不得的（读写都要批的、经链接指到范围外的），各项是真实路径', async () => {
    writeFileSync(join(project, 'a.md'), 'a');
    writeFileSync(join(project, '.env'), 'TOKEN=1');
    mkdirSync(join(project, 'sub'));
    symlinkSync(outside, join(project, 'out'));
    const files = storage.local!(credentialOf('isolated'));
    const entries = await files.list(project);
    expect(entries.map(entry => [entry.name, entry.path, entry.isDirectory])).toEqual([
      ['sub', join(project, 'sub'), true],
      ['a.md', join(project, 'a.md'), false],
    ]);
  });

  it('移动两端与删除按整个换掉判：装着受保护路径里某个具体位置的目录删不得、移不得，里面别的照常', async () => {
    mkdirSync(join(plugins, 'other'));
    writeFileSync(join(plugins, 'other', 'a.txt'), 'a');
    const files = storage.local!(credentialOf('workspace', { extraRoots: [plugins] }));
    await expect(files.delete(plugins)).rejects.toThrow(plugins);
    await expect(files.move(plugins, join(project, 'p'))).rejects.toThrow(plugins);
    await files.move(join(plugins, 'other', 'a.txt'), join(project, 'a.txt'));
    await files.delete(join(plugins, 'other'));
    expect(readFileSync(join(project, 'a.txt'), 'utf8')).toBe('a');
  });

  it('移动的目标已存在时拒；覆写已有文件沿用它的权限位', async () => {
    const files = storage.local!(credentialOf('isolated'));
    writeFileSync(join(project, 'a.sh'), 'old');
    chmodSync(join(project, 'a.sh'), 0o755);
    writeFileSync(join(project, 'b.sh'), 'b');
    await expect(files.move(join(project, 'b.sh'), join(project, 'a.sh'))).rejects.toThrow(/已存在/);
    await files.writeFile(join(project, 'a.sh'), 'new');
    expect(readFileSync(join(project, 'a.sh'), 'utf8')).toBe('new');
    expect(statSync(join(project, 'a.sh')).mode & 0o777).toBe(0o755);
  });

  it('写的目标是目录、移动的源不存在：拒，且不给检查点留记录（否则回滚会按新建删掉整个目录）', async () => {
    const files = storage.local!(credentialOf('isolated'));
    mkdirSync(join(project, 'd'));
    await expect(files.writeFile(join(project, 'd'), 'x')).rejects.toThrow(/目录/);
    await expect(files.move(join(project, 'none.txt'), join(project, 'x.txt'))).rejects.toMatchObject({
      code: 'ENOENT',
    });
    expect(mutations).toEqual([]);
  });

  it('密钥文件按身份照旧拦：全机档读它的真实路径也拒；它的位置上是个空目录时也删不得', async () => {
    const files = storage.local!(credentialOf('full'));
    await expect(files.readFile(join(data, 'secrets.yaml'))).rejects.toThrow();
    rmSync(join(data, 'secrets.yaml'));
    mkdirSync(join(data, 'secrets.yaml'));
    await expect(files.rmdir(join(data, 'secrets.yaml'))).rejects.toThrow(/密钥文件/);
  });

  it('经视图的写入、建目录、移动、删除交检查点，按真实路径；要新建的每一级目录从上往下各交一次；存储地址的写入不交', async () => {
    const files = storage.local!(credentialOf('isolated'));
    await files.writeFile(join(project, 'a.md'), 'a');
    await files.mkdir(join(project, 'd'));
    await files.move(join(project, 'a.md'), join(project, 'd', 'b.md'));
    await files.writeFile(join(project, 'x', 'y', 'c.md'), 'c');
    await files.move(join(project, 'd', 'b.md'), join(project, 'm', 'b.md'));
    await files.mkdir(join(project, 'x'));
    await files.delete(join(project, 'd'));
    await storage.writeFile('workspace:/w.md', 'w');
    expect(mutations).toEqual([
      [join(project, 'a.md'), 'write'],
      [join(project, 'd'), 'mkdir'],
      [join(project, 'a.md'), 'rename', join(project, 'd', 'b.md')],
      [join(project, 'x'), 'mkdir'],
      [join(project, 'x', 'y'), 'mkdir'],
      [join(project, 'x', 'y', 'c.md'), 'write'],
      [join(project, 'm'), 'mkdir'],
      [join(project, 'd', 'b.md'), 'rename', join(project, 'm', 'b.md')],
      [join(project, 'd'), 'delete'],
    ]);
  });

  it('rmdir 只删空目录：不空的、不是目录的抛错且不交检查点，不存在的抛「不存在」；删得了的交检查点同删除', async () => {
    const files = storage.local!(credentialOf('isolated'));
    mkdirSync(join(project, 'empty'));
    mkdirSync(join(project, 'full'));
    writeFileSync(join(project, 'full', 'keep.txt'), 'k');
    await files.rmdir(join(project, 'empty'));
    await expect(files.rmdir(join(project, 'full'))).rejects.toThrow(/不是空的/);
    await expect(files.rmdir(join(project, 'full', 'keep.txt'))).rejects.toThrow(/不是目录/);
    await expect(files.rmdir(join(project, 'none'))).rejects.toMatchObject({ code: 'ENOENT' });
    expect(existsSync(join(project, 'empty'))).toBe(false);
    expect(readFileSync(join(project, 'full', 'keep.txt'), 'utf8')).toBe('k');
    expect(mutations).toEqual([[join(project, 'empty'), 'delete']]);
  });

  it('stat 带权限位；新建文件可指定权限位，覆写已有文件照旧沿用它的', async () => {
    const files = storage.local!(credentialOf('isolated'));
    await files.writeFile(join(project, 'run.sh'), 'x', { mode: 0o700 });
    expect(statSync(join(project, 'run.sh')).mode & 0o777).toBe(0o700);
    expect((await files.stat(join(project, 'run.sh'))).mode).toBe(0o700);
    chmodSync(join(project, 'run.sh'), 0o755);
    await files.writeFile(join(project, 'run.sh'), 'y', { mode: 0o600 });
    expect(statSync(join(project, 'run.sh')).mode & 0o777).toBe(0o755);
  });
});

describe('业务层的 local', () => {
  it('选中的存储没有本机文件视图时，调用本身抛错，调用方不用判存在', async () => {
    const app = new App({ logger: silentLogger() });
    app.bind({ provide }).provide.use(storageService, {} as StorageService);
    const bound = app.bind({ storage: storageService }).storage.use;
    expect(() => bound.local({} as ReachCredential)).toThrow('存储提供者不支持 local');
    await app.stop();
  });
});
