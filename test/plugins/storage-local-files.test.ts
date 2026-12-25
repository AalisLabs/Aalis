import { execFileSync, spawn } from 'node:child_process';
import { once } from 'node:events';
import {
  chmodSync,
  closeSync,
  constants,
  existsSync,
  linkSync,
  lstatSync,
  mkdirSync,
  mkdtempSync,
  openSync,
  readdirSync,
  readFileSync,
  realpathSync,
  renameSync,
  rmSync,
  statSync,
  symlinkSync,
  writeFileSync,
} from 'node:fs';
import type { FileHandle } from 'node:fs/promises';
import { createServer } from 'node:net';
import { tmpdir } from 'node:os';
import { basename, join } from 'node:path';
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import { checkpoint } from '../../packages/api-checkpoint/src/index.js';
import {
  type AccessTier,
  matchesRule,
  type ProtectedLists,
  type ReachCredential,
  type ReachInput,
  resolveReach,
  sandboxPolicyOf,
} from '../../packages/api-reach/src/index.js';
import {
  type LocalFiles,
  type MutationOutcome,
  type MutationReader,
  type StorageService,
  storage as storageService,
} from '../../packages/api-storage/src/index.js';
import { App, provide } from '../../packages/core/src/index.js';
import { issueCredential } from '../../packages/plugin-reach/src/credential.js';
import type { ReachPaths } from '../../packages/plugin-reach/src/guards.js';
import { realOf } from '../../packages/plugin-reach/src/host-dirs.js';
import storageLocal from '../../packages/plugin-storage-local/src/index.js';
import { provideHostPaths } from '../fixtures/host-paths.js';
import { allows, LIMITS, listsOf, reachOf, storageDirsIn } from '../fixtures/reach.js';
import { deferred } from '../helpers/deferred.js';
import { within } from '../helpers/settling.js';
import { silentLogger } from '../helpers/silent-logger.js';

// ════════════════════════════════════════════════════════════
// 本机文件视图：按一张触及凭据读写本机的真实路径。每次操作按凭据此刻的判定再核一次（批过的一次性目标也认），判定之后
// 换成链接的照样拦；列目录不带出读不得的；移动两端与删除按整个换掉判；受保护的路径只按凭据判。经视图的改动交检查点，
// 按真实路径，原内容经只读者读（这次要改的路径不按凭据的读许可）；存储地址的写入不交。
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
/** 安装集外加载的插件目录 plugins/zz-ext 在只有写要批的路径里（本应用的程序） */
let lists: ProtectedLists;
let storage: StorageService;
/** 检查点替身收到的改动：路径、操作、移动的目标 */
let mutations: Array<[string, string, string?]>;
/** 视图撤回了记录的改动：路径、操作 */
let withdrawn: Array<[string, string]>;
/** 交了检查点、还没报怎样了的改动数 */
let unreported: number;
/** 检查点替身收到的只读者，按收到的先后 */
let readers: MutationReader[];
/** 检查点替身收到改动时另做的一步（判过之后、落盘之前），收操作名 */
let duringSnapshot: ((op: string) => void) | undefined;
/** 视图报改动怎样了时另做的一步，收路径 */
let onReported: ((path: string) => void) | undefined;
/** 凭据规整要判的路径时另做的一步（取过真实路径之后、判之前），收规整后的路径 */
let duringJudge: ((path: string) => void) | undefined;
/**
 * 系统调用的替身照真实实现做，另记下打开的文件、取过真实路径的路径与同时在途的查属性个数，查属性、列目录之后另做 after（收调用名
 * 与交给它的路径）：在视图的两个系统调用之间插进一步
 */
const fsCalls = vi.hoisted(() => ({
  after: undefined as ((call: 'stat' | 'readdir', path: string) => void) | undefined,
  /** 取路径本身的信息之前另做的一步（抛错即取不到），收路径 */
  beforeLstat: undefined as ((path: string) => void) | undefined,
  /** 写文件之前另做的一步（抛错即这次写失败），收路径 */
  beforeWrite: undefined as ((path: string) => void) | undefined,
  /** 改权限位之前另做的一步（抛错即改不了），收路径 */
  beforeChmod: undefined as ((path: string) => void) | undefined,
  opened: [] as FileHandle[],
  realpaths: [] as string[],
  stats: { now: 0, max: 0 },
}));
vi.mock('node:fs/promises', async importOriginal => {
  const fs = await importOriginal<typeof import('node:fs/promises')>();
  return {
    ...fs,
    stat: (async (...args: Parameters<typeof fs.stat>) => {
      fsCalls.stats.max = Math.max(fsCalls.stats.max, ++fsCalls.stats.now);
      try {
        const result = await fs.stat(...args);
        fsCalls.after?.('stat', String(args[0]));
        return result;
      } finally {
        fsCalls.stats.now--;
      }
    }) as typeof fs.stat,
    lstat: (async (...args: Parameters<typeof fs.lstat>) => {
      fsCalls.beforeLstat?.(String(args[0]));
      return fs.lstat(...args);
    }) as typeof fs.lstat,
    realpath: (async (...args: Parameters<typeof fs.realpath>) => {
      fsCalls.realpaths.push(String(args[0]));
      return fs.realpath(...args);
    }) as typeof fs.realpath,
    readdir: (async (...args: Parameters<typeof fs.readdir>) => {
      const result = await fs.readdir(...args);
      fsCalls.after?.('readdir', String(args[0]));
      return result;
    }) as typeof fs.readdir,
    writeFile: (async (...args: Parameters<typeof fs.writeFile>) => {
      fsCalls.beforeWrite?.(String(args[0]));
      return fs.writeFile(...args);
    }) as typeof fs.writeFile,
    chmod: (async (...args: Parameters<typeof fs.chmod>) => {
      fsCalls.beforeChmod?.(String(args[0]));
      return fs.chmod(...args);
    }) as typeof fs.chmod,
    open: (async (...args: Parameters<typeof fs.open>) => {
      const handle = await fs.open(...args);
      fsCalls.opened.push(handle);
      return handle;
    }) as typeof fs.open,
  };
});
/** 打开过、还没关的文件 */
const stillOpen = () => fsCalls.opened.filter(handle => handle.fd !== -1);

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
  withdrawn = [];
  unreported = 0;
  readers = [];
  duringSnapshot = undefined;
  onReported = undefined;
  duringJudge = undefined;
  fsCalls.after = undefined;
  fsCalls.beforeLstat = undefined;
  fsCalls.beforeWrite = undefined;
  fsCalls.beforeChmod = undefined;
  fsCalls.opened = [];
  app.bind({ provide }).provide.use(checkpoint, {
    async beforeMutate(path: string, op: string, reader: (typeof readers)[number], toPath?: string) {
      mutations.push(toPath === undefined ? [path, op] : [path, op, toPath]);
      readers.push(reader);
      duringSnapshot?.(op);
      unreported++;
      return (outcome: MutationOutcome) => {
        unreported--;
        onReported?.(path);
        if (outcome === 'undone') withdrawn.push([path, op]);
      };
    },
  } as never);
  await app.plugins.register(storageLocal, {});
  storage = app.bind({ storage: storageService }).storage.use;
});

afterEach(async () => {
  await app.stop();
  rmSync(base, { recursive: true, force: true });
  expect(unreported, '交了检查点的每一次改动都报了怎样了').toBe(0);
});

/** 读完一个流 */
async function text(stream: ReadableStream<Uint8Array>): Promise<string> {
  let out = '';
  for await (const chunk of stream) out += Buffer.from(chunk).toString();
  return out;
}

/** 项目工作区的一张凭据：附加目录 extraRoots；要判的路径经 canonical 规整，缺省取真实路径 */
function credentialOf(
  tier: AccessTier,
  input: Partial<ReachInput> = {},
  canonical = (path: string) => realOf(path, process.platform),
): ReachCredential {
  return issueCredential(
    () =>
      resolveReach({
        tier,
        onBoundary: 'ask',
        network: 'tier',
        home: project,
        extraRoots: [],
        gitDirs: [],
        guardOnlyGitDirs: [],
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
      canonical: async path => {
        const real = await canonical(path);
        duringJudge?.(real);
        return real;
      },
      noSandbox: () => undefined,
      touched: () => undefined,
    },
  );
}

/** 把路径上的这一级换成指向 target 的符号链接：沙箱里的命令在围栏里做得到的那一步 */
function swapForLink(path: string, target: string): void {
  rmSync(path, { recursive: true });
  symlinkSync(target, path);
}

/** 临时目录所在的卷把 ſ 与 s 认作同名（macOS 的 APFS） */
const longSFolds = (() => {
  const dir = mkdtempSync(join(tmpdir(), 'aalis-case-'));
  try {
    writeFileSync(join(dir, 's'), '');
    return existsSync(join(dir, 'ſ'));
  } finally {
    rmSync(dir, { recursive: true, force: true });
  }
})();

/** 临时目录所在的卷不分大小写（macOS 与 Windows 的默认） */
const caseInsensitive = (() => {
  const dir = mkdtempSync(join(tmpdir(), 'aalis-case-'));
  try {
    writeFileSync(join(dir, 'a'), '');
    return existsSync(join(dir, 'A'));
  } finally {
    rmSync(dir, { recursive: true, force: true });
  }
})();

describe('本机文件视图', () => {
  it('不带品牌符号的凭据开不了', () => {
    expect(() => storage.local?.({ ...credentialOf('workspace') } as ReachCredential)).toThrow(/凭据/);
  });

  it('围栏里照常读写，交回与结果里的路径是真实路径；相对路径拒', async () => {
    const files = storage.local!(credentialOf('isolated'));
    expect(await files.writeFile(join(raw, 'u', 'proj', 'a.md'), 'hello')).toBe(join(project, 'a.md'));
    expect(readFileSync(join(project, 'a.md'), 'utf8')).toBe('hello');
    expect(await files.readFile(join(project, 'a.md'), 'utf8')).toBe('hello');
    expect(stillOpen()).toEqual([]);
    expect(await text(await files.createReadStream(join(project, 'a.md')))).toBe('hello');
    expect(stillOpen()).toEqual([]);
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

  it.skipIf(process.platform === 'win32')(
    '读流是标准流，读到一半取消就关掉文件：本机文件视图、交给检查点的只读者与存储地址都一样',
    async () => {
      const files = storage.local!(credentialOf('isolated'));
      const path = await files.writeFile(join(project, 'big.bin'), new Uint8Array(1024 * 1024));
      await storage.writeFile('data:/big.bin', new Uint8Array(1024 * 1024));
      const openFiles = () => readdirSync('/dev/fd').length;
      const before = openFiles();
      for (const stream of [
        await files.createReadStream(path),
        await readers[0].createReadStream(path),
        (await storage.createReadStream('data:/big.bin')).stream,
      ]) {
        const reader = stream.getReader();
        const { value } = await reader.read();
        expect(value).toBeInstanceOf(Uint8Array);
        expect(value!.byteLength, '一块一块读，不整份读进内存').toBeLessThan(1024 * 1024);
        await reader.cancel();
      }
      await vi.waitFor(() => expect(openFiles()).toBe(before));
    },
  );

  it('读到一半读不出：以那个原因失败，文件关掉', async () => {
    const files = storage.local!(credentialOf('isolated'));
    const stream = await files.createReadStream(await files.writeFile(join(project, 'a.md'), 'hello'));
    fsCalls.opened.at(-1)!.read = async () => Promise.reject(new Error('EIO'));
    await expect(text(stream)).rejects.toThrow('EIO');
    expect(stillOpen()).toEqual([]);
  });

  // 命名管道打开时要等写入方，等不到就一直挂着
  // unix socket 打开就报错（不是这一句）
  it.skipIf(process.platform === 'win32')('只读普通文件：目录、命名管道、unix socket 拒读，不打开', async () => {
    const files = storage.local!(credentialOf('isolated'));
    const fifo = join(project, 'pipe');
    execFileSync('mkfifo', [fifo]);
    const socket = createServer();
    await new Promise<void>(resolve => socket.listen(join(project, 'sock'), resolve));
    try {
      const notRegular = '不是普通文件（命名管道、设备等），不读';
      await expect(within(files.readFile(fifo), 2000)).rejects.toThrow(notRegular);
      await expect(within(files.createReadStream(fifo), 2000)).rejects.toThrow(notRegular);
      await expect(files.readFile(join(project, 'sock'))).rejects.toThrow(notRegular);
      await expect(files.readFile(project)).rejects.toThrow('不能读取目录');
      await expect(files.createReadStream(project)).rejects.toThrow('不能读取目录');
    } finally {
      await new Promise(resolve => socket.close(resolve));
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

  // f.md 与 é.md：按名字排的次序与目录里的次序（按字节）不同
  it('列目录不带出读不得的（读写都要批的、经链接指到范围外的），各项是真实路径；先目录后文件，各按名字排', async () => {
    writeFileSync(join(project, 'f.md'), 'f');
    writeFileSync(join(project, 'é.md'), 'e');
    writeFileSync(join(project, 'a.md'), 'a');
    writeFileSync(join(project, '.env'), 'TOKEN=1');
    mkdirSync(join(project, 'sub'));
    symlinkSync(outside, join(project, 'out'));
    const files = storage.local!(credentialOf('isolated'));
    const entries = await files.list(project);
    expect(entries.map(entry => [entry.name, entry.path, entry.isDirectory])).toEqual([
      ['sub', join(project, 'sub'), true],
      ['a.md', join(project, 'a.md'), false],
      ['é.md', join(project, 'é.md'), false],
      ['f.md', join(project, 'f.md'), false],
    ]);
  });

  it('列目录：不是链接的项直接拼出路径、不取真实路径，链接才取；一批里的项同时判、取属性，同时在途的至多 16 个', async () => {
    for (let i = 0; i < 40; i++) writeFileSync(join(project, `f${i}`), '');
    symlinkSync(join(project, 'f0'), join(project, 'link'));
    // 凭据原样认路径：取真实路径的只有视图自己
    const files = storage.local!(credentialOf('isolated', {}, async path => path));
    fsCalls.realpaths = [];
    fsCalls.stats.max = 0;
    const entries = await files.list(project);
    expect(entries).toHaveLength(41);
    expect(fsCalls.realpaths.filter(path => path.startsWith(`${project}/`))).toEqual([join(project, 'link')]);
    expect(fsCalls.stats.max).toBeGreaterThan(1);
    expect(fsCalls.stats.max).toBeLessThanOrEqual(16);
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

  it('排他写：目标早就在的报目标已存在、不交快照；查过不在之后、写之前它出现了，同样报目标已存在，那份原样', async () => {
    const files = storage.local!(credentialOf('isolated'));
    writeFileSync(join(project, 'old.md'), 'old');
    await expect(files.writeFile(join(project, 'old.md'), 'mine', { exclusive: true })).rejects.toThrow(/已存在/);
    expect(mutations).toEqual([]);
    const target = join(project, 'new.md');
    duringSnapshot = op => {
      if (op === 'write') writeFileSync(target, 'other');
    };
    await expect(files.writeFile(target, 'mine', { exclusive: true })).rejects.toThrow(/已存在/);
    expect(readFileSync(target, 'utf8')).toBe('other');
    expect(readFileSync(join(project, 'old.md'), 'utf8')).toBe('old');
    expect(withdrawn).toEqual([[target, 'write']]);
  });

  it('整份写先写的临时文件，macOS 的沙箱策略里一律拒：沙箱里的命令给它另起不了名字', async () => {
    const files = storage.local!(credentialOf('isolated'));
    const staged: string[] = [];
    fsCalls.beforeWrite = path => staged.push(path.replace('/.nofollow', ''));
    await files.writeFile(join(project, 'new.md'), 'x');
    expect(staged.map(path => join(path, '..'))).toEqual([project]);
    const { alwaysDeny } = sandboxPolicyOf(
      reachOf({ home: project, lists: { platform: 'darwin', guardReadWrite: [], guardWrite: [] } }),
    );
    expect(alwaysDeny.some(rule => matchesRule(rule, staged[0], 'darwin'))).toBe(true);
  });

  it('写不成时：排他写不留下目标；覆写已有文件的，原文件不动', async () => {
    const files = storage.local!(credentialOf('isolated'));
    writeFileSync(join(project, 'old.md'), 'old');
    fsCalls.beforeWrite = () => {
      throw new Error('写不进');
    };
    await expect(files.writeFile(join(project, 'new.md'), 'x', { exclusive: true })).rejects.toThrow('写不进');
    await expect(files.writeFile(join(project, 'old.md'), 'x')).rejects.toThrow('写不进');
    expect(readdirSync(project).sort()).toEqual(['old.md']);
    expect(readFileSync(join(project, 'old.md'), 'utf8')).toBe('old');
    expect(withdrawn).toEqual([
      [join(project, 'new.md'), 'write'],
      [join(project, 'old.md'), 'write'],
    ]);
  });

  it.skipIf(process.platform === 'win32' || process.getuid?.() === 0)(
    '排他写没写成、占位也删不掉：建出来的空文件还在，检查点的记录不撤回',
    async () => {
      const files = storage.local!(credentialOf('isolated'));
      // 占住目标之后、写临时文件之前，这个目录变成只读
      fsCalls.beforeWrite = () => chmodSync(project, 0o555);
      try {
        await expect(files.writeFile(join(project, 'new.md'), 'x', { exclusive: true })).rejects.toThrow('EACCES');
      } finally {
        chmodSync(project, 0o755);
      }
      expect(readdirSync(project)).toEqual(['new.md']);
      expect(withdrawn).toEqual([]);
    },
  );

  it.skipIf(process.platform === 'win32' || process.getuid?.() === 0)(
    '建目录没建成：没建成的那一级撤回检查点的记录，已经在了的照留，更下面的不交',
    async () => {
      const levels = [join(project, 'a'), join(project, 'a', 'b'), join(project, 'a', 'b', 'c')];
      // 最上面一级交过快照之后、落盘之前，它出现了，而且只读
      duringSnapshot = () => {
        if (mutations.length === 1) mkdirSync(levels[0], { mode: 0o555 });
      };
      try {
        await expect(storage.local!(credentialOf('isolated')).mkdir(levels[2])).rejects.toThrow('EACCES');
      } finally {
        chmodSync(levels[0], 0o755);
      }
      expect(mutations).toEqual(levels.slice(0, 2).map(path => [path, 'mkdir']));
      expect(withdrawn).toEqual([[levels[1], 'mkdir']]);
    },
  );

  it.runIf(process.platform === 'darwin')('整条路径接近系统上限的已有文件写得了：临时文件名不长', async () => {
    let dir = project;
    while (dir.length < 800) dir = join(dir, 'p'.repeat(150));
    dir = join(dir, 'q'.repeat(999 - dir.length));
    mkdirSync(dir, { recursive: true });
    const path = join(dir, 'f'.repeat(20));
    writeFileSync(path, 'old');
    await storage.local!(credentialOf('isolated')).writeFile(path, 'new');
    expect(readFileSync(path, 'utf-8')).toBe('new');
  });

  it('名字有 250 字节的已有文件写得了：临时文件名不随原名变长', async () => {
    const long = join(project, `${'a'.repeat(246)}.txt`);
    writeFileSync(long, 'old');
    await storage.local!(credentialOf('isolated')).writeFile(long, 'new');
    expect(readFileSync(long, 'utf8')).toBe('new');
  });

  it.each([
    ['文件', (path: string) => writeFileSync(path, 'S')],
    ['目录', (path: string) => mkdirSync(path)],
  ])('移动%s：交快照之前先占住目标，快照期间别人在目标位置建不出东西，改名换掉的是占位', async (kind, make) => {
    const files = storage.local!(credentialOf('isolated'));
    make(join(project, 's'));
    const others: string[] = [];
    duringSnapshot = op => {
      if (op !== 'rename') return;
      try {
        writeFileSync(join(project, 't'), 'other', { flag: 'wx' });
        others.push('建成');
      } catch (err) {
        others.push(String((err as NodeJS.ErrnoException).code));
      }
    };
    await files.move(join(project, 's'), join(project, 't'));
    expect(others).toEqual(['EEXIST']);
    expect(existsSync(join(project, 's'))).toBe(false);
    if (kind === '文件') expect(readFileSync(join(project, 't'), 'utf8')).toBe('S');
    else expect(statSync(join(project, 't')).isDirectory()).toBe(true);
  });

  it('目标在查过之后、占住之前出现：报目标已存在，不交移动的快照，那份与源都不动', async () => {
    const files = storage.local!(credentialOf('isolated'));
    writeFileSync(join(project, 's'), 'S');
    const target = join(project, 'new', 't');
    // 目标的上级还不在：顺带建它时交的快照之后、占住目标之前，别人建出了目标
    duringSnapshot = op => {
      if (op !== 'mkdir') return;
      mkdirSync(join(project, 'new'));
      writeFileSync(target, 'other');
    };
    await expect(files.move(join(project, 's'), target)).rejects.toThrow(/已存在/);
    expect(mutations.map(([, op]) => op)).toEqual(['mkdir']);
    expect(readFileSync(target, 'utf8')).toBe('other');
    expect(readFileSync(join(project, 's'), 'utf8')).toBe('S');
  });

  it.each([
    ['文件', (path: string) => writeFileSync(path, 'S')],
    ['目录', (path: string) => mkdirSync(path)],
  ])('移动%s时交快照失败：删掉占位，目标不留，源不动', async (_kind, make) => {
    const files = storage.local!(credentialOf('isolated'));
    make(join(project, 's'));
    duringSnapshot = op => {
      if (op === 'rename') throw new Error('快照写不进');
    };
    await expect(files.move(join(project, 's'), join(project, 't'))).rejects.toThrow('快照写不进');
    expect(existsSync(join(project, 't'))).toBe(false);
    expect(existsSync(join(project, 's'))).toBe(true);
  });

  it('移动目录时别人往占位目录里放了东西：改名失败，那份东西留着，源不动', async () => {
    const files = storage.local!(credentialOf('isolated'));
    mkdirSync(join(project, 's'));
    writeFileSync(join(project, 's', 'x'), 'S');
    duringSnapshot = op => {
      if (op === 'rename') writeFileSync(join(project, 't', 'y'), 'other');
    };
    await expect(files.move(join(project, 's'), join(project, 't'))).rejects.toThrow();
    expect(readFileSync(join(project, 't', 'y'), 'utf8')).toBe('other');
    expect(readFileSync(join(project, 's', 'x'), 'utf8')).toBe('S');
    expect(withdrawn).toEqual([[join(project, 's'), 'rename']]);
  });

  it.skipIf(!caseInsensitive)(
    '大小写不敏感的卷上只改大小写的移动照常改名；移到自己、移到同一个文件的另一个名字（硬链接，同一目录或别的目录）报目标已存在',
    async () => {
      const files = storage.local!(credentialOf('isolated'));
      writeFileSync(join(project, 'readme.md'), 'R');
      await files.move(join(project, 'readme.md'), join(project, 'README.md'));
      expect(readdirSync(project)).toEqual(['README.md']);
      expect(readFileSync(join(project, 'README.md'), 'utf8')).toBe('R');
      expect(mutations).toEqual([[join(project, 'readme.md'), 'rename', join(project, 'README.md')]]);
      await expect(files.move(join(project, 'README.md'), join(project, 'README.md'))).rejects.toThrow(/已存在/);
      linkSync(join(project, 'README.md'), join(project, 'B.md'));
      await expect(files.move(join(project, 'README.md'), join(project, 'b.md'))).rejects.toThrow(/已存在/);
      mkdirSync(join(project, 'sub'));
      linkSync(join(project, 'README.md'), join(project, 'sub', 'README.md'));
      await expect(files.move(join(project, 'README.md'), join(project, 'sub', 'readme.md'))).rejects.toThrow(/已存在/);
      expect(readdirSync(project).sort()).toEqual(['B.md', 'README.md', 'sub']);
      expect(readdirSync(join(project, 'sub'))).toEqual(['README.md']);
    },
  );

  it.skipIf(!longSFolds)('ſ 与 s 认作同名的卷上，名字只差这一处的移动照常改名', async () => {
    const files = storage.local!(credentialOf('isolated'));
    writeFileSync(join(project, 'ſx.md'), 'S');
    await files.move(join(project, 'ſx.md'), join(project, 'sx.md'));
    expect(readdirSync(project)).toEqual(['sx.md']);
    expect(readFileSync(join(project, 'sx.md'), 'utf8')).toBe('S');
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

  it('受保护的路径只按凭据判：全机档读数据目录里的密钥文件照读；隔离档批了写主配置，写得进', async () => {
    expect(await storage.local!(credentialOf('full')).readFile(join(data, 'secrets.yaml'), 'utf8')).toBe(
      'key: SECRET\n',
    );
    writeFileSync(paths.config, 'logLevel: info\n');
    const credential = credentialOf('isolated');
    expect(await credential.require([{ effect: 'write', path: paths.config }], async () => ({ ok: true }))).toEqual({
      allowed: true,
    });
    await storage.local!(credential).writeFile(paths.config, 'logLevel: debug\n');
    expect(readFileSync(paths.config, 'utf8')).toBe('logLevel: debug\n');
  });

  it('交给检查点的只读者：这次要改的路径不按凭据的读许可，批了写的围栏外文件读得到；经链接指到别处的与别的路径照凭据判', async () => {
    const target = join(outside, 'x.txt');
    writeFileSync(target, 'OLD');
    writeFileSync(join(outside, 'y.txt'), 'Y');
    symlinkSync(join(outside, 'y.txt'), join(project, 'link'));
    const credential = credentialOf('isolated');
    await credential.require([{ effect: 'write', path: target }], async () => ({ ok: true }));
    expect(await allows(credential, 'read', target)).toBe(false);
    const files = storage.local!(credential);
    await files.writeFile(target, 'NEW');
    await files.move(join(project, 'link'), join(project, 'moved'));
    const [written, moved] = readers;
    expect((await written.lstat(target)).size).toBe(3);
    expect(await text(await written.createReadStream(target))).toBe('NEW');
    for (const path of [join(outside, 'y.txt'), join(data, 'secrets.yaml')]) {
      await expect(written.lstat(path)).rejects.toThrow('不能读');
      await expect(written.createReadStream(path)).rejects.toThrow('不能读');
    }
    // 链接本身是这次改的，指到的那边不是
    expect((await moved.lstat(join(project, 'moved'))).link).toBe(join(outside, 'y.txt'));
    await expect(moved.createReadStream(join(project, 'moved'))).rejects.toThrow('不能读');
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
    expect(withdrawn, '做成的不撤回').toEqual([]);
  });

  it('大小写与磁盘上不同的写法：交检查点与交回的都是磁盘上的写法', async ctx => {
    writeFileSync(join(project, 'A.md'), 'a');
    if (!existsSync(join(project, 'a.md'))) return ctx.skip(); // 分大小写的卷上是两个文件
    for (const name of ['B.md', 'C']) mkdirSync(join(project, name));
    const files = storage.local!(credentialOf('isolated'));
    expect(await files.writeFile(join(project, 'a.md'), 'x')).toBe(join(project, 'A.md'));
    expect(await files.move(join(project, 'a.md'), join(project, 'd.md'))).toMatchObject({
      from: join(project, 'A.md'),
    });
    expect(await files.delete(join(project, 'b.md'))).toBe(join(project, 'B.md'));
    await files.rmdir(join(project, 'c'));
    expect(mutations.map(([path, op]) => [path, op])).toEqual([
      [join(project, 'A.md'), 'write'],
      [join(project, 'A.md'), 'rename'],
      [join(project, 'B.md'), 'delete'],
      [join(project, 'C'), 'rmdir'],
    ]);

    mutations.length = 0;
    mkdirSync(join(project, 'Kept'));
    expect(await files.mkdir(join(project, 'kept'))).toBe(join(project, 'Kept'));
    // 同时用两种写法建同一个上级：建成的是先到的那一种
    const made = await Promise.all([files.mkdir(join(project, 'Top', 'x')), files.mkdir(join(project, 'TOP', 'y'))]);
    const top = join(project, readdirSync(project).find(name => name.toLowerCase() === 'top')!);
    expect(made).toEqual([join(top, 'x'), join(top, 'y')]);
    expect(mutations.map(([path]) => path)).toEqual(expect.arrayContaining([join(top, 'x'), join(top, 'y')]));
    writeFileSync(join(project, 'm'), 'm');
    const [written, moved] = await Promise.all([
      files.writeFile(join(project, 'Up', 'x'), 'x'),
      files.move(join(project, 'm'), join(project, 'UP', 'y')),
    ]);
    const up = join(project, readdirSync(project).find(name => name.toLowerCase() === 'up')!);
    expect([written, moved.to]).toEqual([join(up, 'x'), join(up, 'y')]);
    // 取内容期间命令用另一种写法建了上级
    const content = async () => {
      mkdirSync(join(project, 'Late'));
      return 'x';
    };
    expect(await files.writeFile(join(project, 'late', 'x'), content)).toBe(join(project, 'Late', 'x'));
  });

  it('lstat 看路径本身：链接带着目标，断掉的也取得到；路径是磁盘上的写法；按它自己的路径判许不许读', async ctx => {
    const files = storage.local!(credentialOf('isolated'));
    writeFileSync(join(project, 'A.md'), 'aa');
    writeFileSync(join(outside, 'x.txt'), 'x');
    symlinkSync(join(outside, 'x.txt'), join(project, 'Link'));
    symlinkSync('none', join(project, 'broken'));
    expect(await files.lstat(join(project, 'A.md'))).toMatchObject({ path: join(project, 'A.md'), size: 2 });
    expect((await files.lstat(join(project, 'A.md'))).link).toBeUndefined();
    expect((await files.lstat(join(project, 'Link'))).link).toBe(join(outside, 'x.txt'));
    expect((await files.lstat(join(project, 'broken'))).link).toBe('none');
    await expect(files.lstat(join(project, 'none'))).rejects.toMatchObject({ code: 'ENOENT' });
    await expect(files.lstat(join(outside, 'x.txt'))).rejects.toThrow('不能读');
    if (!existsSync(join(project, 'a.md'))) return ctx.skip(); // 分大小写的卷上没有别的写法
    for (const name of ['A.md', 'Link'])
      expect((await files.lstat(join(project, name.toLowerCase()))).path).toBe(join(project, name));
  });

  it('lstat 的编号：改名、移动、原地改写都不变，换上另一份的是新的', async () => {
    const files = storage.local!(credentialOf('isolated'));
    const idOf = async (name: string) => (await files.lstat(join(project, name))).id;
    mkdirSync(join(project, 'd'));
    for (const name of ['a', 'b']) writeFileSync(join(project, name), name);
    const [dir, a, b] = [await idOf('d'), await idOf('a'), await idOf('b')];
    expect(new Set([dir, a, b]).size).toBe(3);
    await files.move(join(project, 'd'), join(project, 'e'));
    await files.move(join(project, 'a'), join(project, 'e', 'x'));
    writeFileSync(join(project, 'e', 'x'), '原地改写');
    expect([await idOf('e'), await idOf('e/x')]).toEqual([dir, a]);
    await files.writeFile(join(project, 'b'), '换上另一份');
    expect(await idOf('b')).not.toBe(b);
  });

  it('lstat 不经任何链接：上级里有链接的（指到别处的、断掉的、指到读不得的）、上级是文件的，都算不存在', async () => {
    const files = storage.local!(credentialOf('isolated'));
    mkdirSync(join(project, 'real', 'in'), { recursive: true });
    for (const dir of [join(project, 'real'), join(project, 'real', 'in'), outside]) writeFileSync(join(dir, 'x'), 'x');
    for (const [name, target] of [
      ['near', 'real'],
      ['far', outside],
      ['broken', 'none'],
      ['loop', 'loop'],
    ])
      symlinkSync(target, join(project, name));
    for (const path of ['near/x', 'near/in/x', 'far/x', 'broken/x', 'loop/x', 'real/x/y'])
      await expect(files.lstat(join(project, path)), path).rejects.toMatchObject({ code: 'ENOENT' });
    expect((await files.lstat(join(project, 'real', 'in', 'x'))).size).toBe(1);
  });

  it('链接旁边有名字折叠后相同的（ı 与 i）：换着大小写取、移、删到的仍是链接，交检查点的是它在磁盘上的写法', async ctx => {
    const [link, file, upper] = ['alınk', 'alink', 'Alınk'].map(name => join(project, name));
    symlinkSync(join(outside, 'none'), link);
    writeFileSync(file, '正文');
    if (lstatSync(upper, { throwIfNoEntry: false }) === undefined) return ctx.skip(); // 分大小写的卷上没有别的写法
    const files = storage.local!(credentialOf('isolated'));
    expect((await files.lstat(upper)).path).toBe(link);
    expect((await files.move(upper, join(project, 'moved'))).from).toBe(link);
    symlinkSync(join(outside, 'none'), link);
    expect(await files.delete(upper)).toBe(link);
    expect(readdirSync(project).sort()).toEqual(['alink', 'moved']);
    expect(mutations.map(([path]) => path)).toEqual([link, link]);
  });

  it('建目录时连根目录都不在（Windows 上没有这个盘符）：报不存在，不会一直往上找', async () => {
    const files = storage.local!(credentialOf('isolated'));
    let calls = 0;
    fsCalls.beforeLstat = path => {
      if (++calls > 100) throw new Error('停不下来');
      if (project.startsWith(path)) throw Object.assign(new Error(`ENOENT: ${path}`), { code: 'ENOENT' });
    };
    await expect(files.mkdir(join(project, 'new'))).rejects.toThrow('ENOENT');
    expect(mutations).toEqual([]);
  });

  it('建目录：那里是指到目录的链接时算已经在了，交回指到的目录；断掉的链接、文件报已存在', async () => {
    const files = storage.local!(credentialOf('isolated'));
    mkdirSync(join(project, 'real'));
    writeFileSync(join(project, 'file'), 'x');
    for (const [name, target] of [
      ['link', 'real'],
      ['broken', 'none'],
      ['tofile', 'file'],
    ])
      symlinkSync(target, join(project, name));
    expect(await files.mkdir(join(project, 'link'))).toBe(join(project, 'real'));
    for (const name of ['broken', 'tofile', 'file'])
      await expect(files.mkdir(join(project, name)), name).rejects.toMatchObject({ code: 'EEXIST' });
    expect(mutations).toEqual([]);
  });

  it('上级里有断掉的链接：写、建目录、移过去都报不存在，不在它指到的地方建', async () => {
    const files = storage.local!(credentialOf('isolated'));
    writeFileSync(join(project, 'a'), 'a');
    symlinkSync('missing', join(project, 'link'));
    for (const at of ['link/new', 'link/deep/new']) {
      const path = join(project, at);
      for (const act of [
        () => files.writeFile(path, 'x'),
        () => files.mkdir(path),
        () => files.move(join(project, 'a'), path),
      ])
        await expect(act(), at).rejects.toMatchObject({
          code: 'ENOENT',
          message: expect.stringContaining('断掉的链接'),
        });
    }
    expect(readdirSync(project).sort()).toEqual(['a', 'link']);
    expect(mutations).toEqual([]);
  });

  it('建目录给的权限位只用在新建的最后一级，不受 umask 影响；已有的不动', async () => {
    const files = storage.local!(credentialOf('isolated'));
    const modeOf = (name: string) => (statSync(join(project, name)).mode & 0o777).toString(8);
    await files.mkdir(join(project, 'plain'));
    await files.mkdir(join(project, 'up', 'shared'), { mode: 0o777 });
    expect([modeOf('up'), modeOf('up/shared')]).toEqual([modeOf('plain'), '777']);
    await files.mkdir(join(project, 'up', 'shared'), { mode: 0o700 });
    expect(modeOf('up/shared')).toBe('777');
  });

  it('建目录给了权限位的，改好了才报给检查点；改不了的报错，建出来的目录还在，检查点的记录不撤回', async () => {
    const files = storage.local!(credentialOf('isolated'));
    const reported: number[] = [];
    onReported = path => reported.push(statSync(path).mode & 0o777);
    await files.mkdir(join(project, 'a'), { mode: 0o700 });
    expect(reported).toEqual([0o700]);
    fsCalls.beforeChmod = () => {
      throw new Error('改不了');
    };
    await expect(files.mkdir(join(project, 'b'), { mode: 0o700 })).rejects.toThrow('改不了');
    expect(readdirSync(project)).toEqual(['a', 'b']);
    expect(withdrawn).toEqual([]);
  });

  it('断掉的链接删得掉、移得走', async () => {
    const files = storage.local!(credentialOf('isolated'));
    for (const name of ['a', 'b']) symlinkSync(join(project, 'none'), join(project, name));
    await files.delete(join(project, 'a'));
    await files.move(join(project, 'b'), join(project, 'c'));
    expect(readdirSync(project)).toEqual(['c']);
  });

  it('链接与它指的文件名字折叠后相同（分大小写的卷上只差大小写的也是）：删的、移的都是链接本身', async ctx => {
    // 用磁盘认作两个名字、折叠后相同的 ı 与 i，分不分大小写的卷上都建得出
    const [link, file] = ['lınk', 'link'].map(name => join(project, name));
    writeFileSync(file, '正文');
    if (existsSync(link)) return ctx.skip();
    const files = storage.local!(credentialOf('isolated'));
    symlinkSync(file, link);
    expect(await files.delete(link)).toBe(link);
    symlinkSync(file, link);
    await files.move(link, join(project, 'moved'));
    expect(readdirSync(project).sort()).toEqual(['link', 'moved']);
    expect(lstatSync(join(project, 'moved')).isSymbolicLink()).toBe(true);
    expect(readFileSync(file, 'utf8')).toBe('正文');
  });

  it('rmdir 只删空目录：不空的、不是目录的抛错且不交检查点，不存在的抛「不存在」；删得了的交检查点', async () => {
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
    expect(mutations).toEqual([[join(project, 'empty'), 'rmdir']]);
  });

  it('文件视图与存储地址的删除删得掉按相对路径建出、合起来超过路径长度上限的目录树，链接只删链接本身', async () => {
    // 文件视图那一棵的每层是 8 个汉字（24 个字节）：长度按字节算，按字符数算时 60 层只有 540 个字符
    const ascii = 'a'.repeat(20);
    const wide = '目'.repeat(8);
    /** 在 top 下按相对路径建 60 层名叫 segment 的目录（合计超过 macOS 的 1024 字节），最深处放一个文件与一个指到外面的链接 */
    const deepTree = (top: string, segment: string) => {
      mkdirSync(top, { recursive: true });
      execFileSync('/bin/sh', [
        '-c',
        `cd '${top}' && i=0; while [ $i -lt 60 ]; do mkdir ${segment} && cd ${segment} || exit 1; i=$((i+1)); done; echo x > leaf && ln -s '${outside}' out`,
      ]);
    };
    /** 删不掉时收尾：在第 30 层切开挪到上面，两半都在上限内，afterEach 删得掉 */
    const cut = (top: string, segment: string) => {
      const middle = join(top, ...new Array<string>(30).fill(segment));
      if (existsSync(middle)) execFileSync('/bin/mv', [middle, join(top, 'cut')]);
    };
    writeFileSync(join(outside, 'keep.txt'), 'k');
    const viaView = join(project, 'deep');
    const viaUri = join(paths.tmp, 'zz-deep');
    try {
      deepTree(viaView, wide);
      deepTree(viaUri, ascii);
      expect(await storage.local!(credentialOf('isolated')).delete(viaView)).toBe(viaView);
      await storage.delete('tmp:/zz-deep');
    } finally {
      cut(viaView, wide);
      cut(viaUri, ascii);
    }
    expect(existsSync(viaView)).toBe(false);
    expect(existsSync(viaUri)).toBe(false);
    expect(readFileSync(join(outside, 'keep.txt'), 'utf8')).toBe('k');
  });

  it('存储地址的删除不跟随最后一段的链接：指到上级目录、指到数据目录上级的链接删掉的都是链接本身', async () => {
    const sessions = join(paths.tmp, 'sessions');
    mkdirSync(join(sessions, 'a'), { recursive: true });
    writeFileSync(join(sessions, 'a', 'keep.txt'), 'k');
    symlinkSync(sessions, join(sessions, 'b'));
    // 数据目录的上级里有密钥文件：链接本身不是目录，不按子树拦
    symlinkSync(base, join(paths.tmp, 'up'));
    await storage.delete('tmp:/sessions/b');
    await storage.delete('tmp:/up');
    expect(existsSync(join(sessions, 'b')) || existsSync(join(paths.tmp, 'up'))).toBe(false);
    expect(readFileSync(join(sessions, 'a', 'keep.txt'), 'utf8')).toBe('k');
    expect(readFileSync(join(data, 'secrets.yaml'), 'utf8')).toBe('key: SECRET\n');
    await expect(storage.delete('tmp:/sessions/..')).rejects.toThrow('不能删除根目录');
  });

  it('存储地址的删除：源的上级经链接落到根外的拒，`..` 越到根外再经链接绕回根里的也拒', async () => {
    writeFileSync(join(outside, 'o'), 'o');
    writeFileSync(join(paths.tmp, 'f'), 'f');
    symlinkSync(outside, join(paths.tmp, 'out'));
    symlinkSync(paths.tmp, join(data, 'back'));
    for (const from of ['out/o', '../back/f']) {
      await expect(storage.delete(`tmp:/${from}`)).rejects.toThrow('路径不合法');
    }
    expect(readFileSync(join(outside, 'o'), 'utf8')).toBe('o');
    expect(readFileSync(join(paths.tmp, 'f'), 'utf8')).toBe('f');
  });

  it('存储地址的删除：源的上级经根里的链接仍落在根里的照常', async () => {
    mkdirSync(join(paths.tmp, 'real'));
    for (const name of ['a', 'b']) writeFileSync(join(paths.tmp, 'real', name), name);
    symlinkSync(join(paths.tmp, 'real'), join(paths.tmp, 'alias'));
    await storage.delete('tmp:/alias/a');
    expect(readdirSync(join(paths.tmp, 'real'))).toEqual(['b']);
  });

  it('存储地址的写入与以写的方式交出本地路径：最后一段是链接的拒', async () => {
    writeFileSync(join(outside, 'o'), 'o');
    symlinkSync(join(outside, 'o'), join(paths.tmp, 'lnk'));
    await expect(storage.writeFile('tmp:/lnk', 'x')).rejects.toThrow('不允许写入符号链接');
    await expect(storage.resolveLocalPath!('tmp:/lnk', 'write')).rejects.toThrow('不允许写入符号链接');
    expect(lstatSync(join(paths.tmp, 'lnk')).isSymbolicLink()).toBe(true);
    expect(readFileSync(join(outside, 'o'), 'utf8')).toBe('o');
  });

  it('存储地址：根下以两个点开头的名字在根内，`..` 越到根外的照旧拒', async () => {
    await storage.writeFile('tmp:/..notes.txt', 'n');
    expect(readFileSync(join(paths.tmp, '..notes.txt'), 'utf8')).toBe('n');
    await expect(storage.writeFile('tmp:/../x.txt', 'x')).rejects.toThrow('路径不合法');
  });

  it('stat 带权限位；写时可指定权限位，没指定的覆写沿用原文件的', async () => {
    const files = storage.local!(credentialOf('isolated'));
    await files.writeFile(join(project, 'run.sh'), 'x', { mode: 0o700 });
    expect(statSync(join(project, 'run.sh')).mode & 0o777).toBe(0o700);
    expect((await files.stat(join(project, 'run.sh'))).mode).toBe(0o700);
    chmodSync(join(project, 'run.sh'), 0o755);
    await files.writeFile(join(project, 'run.sh'), 'y');
    expect(statSync(join(project, 'run.sh')).mode & 0o777).toBe(0o755);
    await files.writeFile(join(project, 'run.sh'), 'z', { mode: 0o600 });
    expect(statSync(join(project, 'run.sh')).mode & 0o777).toBe(0o600);
  });
});

describe('同一路径与上下级路径上的改动一件做完再做下一件', () => {
  /** 一次写到一半停住的写入：内容要等 release 才交出 */
  function heldWrite(files: LocalFiles, path: string) {
    const [asked, content] = [deferred(), deferred<string>()];
    const written = files.writeFile(path, () => {
      asked.resolve();
      return content.promise;
    });
    return { asked: asked.promise, written, release: (text: string) => content.resolve(text) };
  }

  it.each<[string, (files: LocalFiles, at: (rel: string) => string) => Promise<unknown>]>([
    ['写同一个文件', (files, at) => files.writeFile(at('d/a'), '后写的')],
    ['经别的写法写同一个文件', (files, at) => files.writeFile(at('link/a'), '后写的')],
    ['移走它', (files, at) => files.move(at('d/a'), at('b'))],
    ['移走它的上级', (files, at) => files.move(at('d'), at('e'))],
    ['移到它的上级里', (files, at) => files.move(at('c'), at('d/a/c')).catch(() => {})],
    ['删掉它的上级', (files, at) => files.delete(at('d'))],
    ['删它的上级（空了才删）', (files, at) => files.rmdir(at('d')).catch(() => {})],
    ['在它下面建目录', (files, at) => files.mkdir(at('d/a/b')).catch(() => {})],
  ])('%s：等先到的写完', async (_name, later) => {
    const at = (rel: string) => join(project, rel);
    mkdirSync(at('d'));
    writeFileSync(at('c'), 'c');
    symlinkSync(at('d'), at('link'));
    // 两个视图各开各的
    const [first, second] = [1, 2].map(() => storage.local!(credentialOf('workspace')));
    const held = heldWrite(first, at('d/a'));
    await held.asked;
    let done = false;
    const after = later(second, at).then(() => {
      done = true;
    });
    // 不相干的照样做
    await second.writeFile(at('other'), 'o');
    await new Promise(resolve => setTimeout(resolve, 30));
    expect(done).toBe(false);
    held.release('先写的');
    expect(await held.written).toBe(at('d/a'));
    await after;
  });

  it('内容给函数的：参数是要写的真实路径，里面按它读得到原文；它抛错时什么都不写、不交检查点，后到的照常做', async () => {
    const files = storage.local!(credentialOf('isolated'));
    const path = join(project, 'a');
    writeFileSync(path, '原文');
    symlinkSync(project, join(project, 'link'));
    await files.writeFile(join(project, 'link/a'), async target => {
      rmSync(join(project, 'link'));
      return `${await files.readFile(target, 'utf8')}，加的`;
    });
    expect(readFileSync(path, 'utf8')).toBe('原文，加的');
    mutations.length = 0;
    const failed = files.writeFile(path, async () => {
      throw new Error('不改了');
    });
    const next = files.move(path, join(project, 'b'));
    await expect(failed).rejects.toThrow('不改了');
    await next;
    expect(readFileSync(join(project, 'b'), 'utf8')).toBe('原文，加的');
    expect(mutations.map(([, op]) => op)).toEqual(['rename']);
  });
});

// 沙箱里的命令在判定与系统调用之间把围栏里的一级换成指向围栏外的链接。用例在判定那一步（凭据规整路径时）或交检查点那一步换。
// 只在 macOS 上：别的系统上没有沙箱，没有能在这段时间里换链接的命令
describe.skipIf(process.platform !== 'darwin')('判过之后路径上哪一级换成了链接：不跟过去', () => {
  const sub = () => join(project, 'sub');
  /** 判到 path 时把 from 换成指向 to 的链接，只换一次 */
  const swapWhenJudging = (path: string, from: string, to: string) => {
    duringJudge = judged => {
      if (judged !== path) return;
      duringJudge = undefined;
      swapForLink(from, to);
    };
  };
  /** 交检查点 op 时把 sub 换成指向围栏外的链接，只换一次 */
  const swapWhenSnapshotting = (op: string) => {
    duringSnapshot = got => {
      if (got !== op) return;
      duringSnapshot = undefined;
      swapForLink(sub(), outside);
    };
  };
  beforeEach(() => {
    mkdirSync(sub());
  });

  it.each([
    ['读文件', (files: LocalFiles, path: string) => files.readFile(path, 'utf8')],
    ['读成流', async (files: LocalFiles, path: string) => text(await files.createReadStream(path))],
    ['取属性', (files: LocalFiles, path: string) => files.stat(path)],
  ])('%s：不读链接指向的', async (_name, read) => {
    writeFileSync(join(sub(), 'x'), 'IN');
    writeFileSync(join(outside, 'x'), 'OUTSIDE');
    swapWhenJudging(join(sub(), 'x'), sub(), outside);
    await expect(read(storage.local!(credentialOf('isolated')), join(sub(), 'x'))).rejects.toThrow();
  });

  it.each([
    ['读文件', (files: LocalFiles, path: string) => files.readFile(path, 'utf8')],
    ['读成流', async (files: LocalFiles, path: string) => text(await files.createReadStream(path))],
  ])('%s：查过是普通文件之后换成命名管道：不挂住、不读，打开的关掉', async (_name, read) => {
    const x = join(project, 'x');
    writeFileSync(x, 'IN');
    fsCalls.after = (call, path) => {
      if (call !== 'stat' || path !== `/.nofollow${x}`) return;
      fsCalls.after = undefined;
      rmSync(x);
      execFileSync('mkfifo', [x]);
    };
    try {
      await expect(within(read(storage.local!(credentialOf('isolated')), x), 2000)).rejects.toThrow(
        '不是普通文件（命名管道、设备等），不读',
      );
      expect(stillOpen()).toEqual([]);
    } finally {
      try {
        closeSync(openSync(x, constants.O_WRONLY | constants.O_NONBLOCK));
      } catch {}
    }
  });

  it('列目录：判过之后目录本身换成链接，或查过是目录之后换成链接：报错，不跟过去', async () => {
    writeFileSync(join(outside, 'x'), 'OUTSIDE');
    const files = storage.local!(credentialOf('workspace'));
    swapWhenJudging(sub(), sub(), join(outside, 'x'));
    await expect(files.list(sub())).rejects.toMatchObject({ code: 'ELOOP' });
    rmSync(sub());
    mkdirSync(sub());
    fsCalls.after = (call, path) => {
      if (call !== 'stat' || path !== `/.nofollow${sub()}`) return;
      fsCalls.after = undefined;
      swapForLink(sub(), outside);
    };
    await expect(files.list(sub())).rejects.toMatchObject({ code: 'ELOOP' });
  });

  it('列目录：判过之后换成链接的那一项不列', async () => {
    writeFileSync(join(project, 'f'), 'IN');
    writeFileSync(join(outside, 'x'), 'OUTSIDE');
    swapWhenJudging(join(project, 'f'), join(project, 'f'), join(outside, 'x'));
    const entries = await storage.local!(credentialOf('isolated')).list(project);
    expect(entries.map(entry => entry.name)).toEqual(['sub']);
  });

  it('写入：不落到链接指向的目录里', async () => {
    swapWhenSnapshotting('write');
    await expect(storage.local!(credentialOf('isolated')).writeFile(join(sub(), 'w.txt'), 'PWNED')).rejects.toThrow();
    expect(existsSync(join(outside, 'w.txt'))).toBe(false);
  });

  it('移动的目标一端：不挪到链接指向的目录里', async () => {
    writeFileSync(join(project, 'a.txt'), 'a');
    swapWhenSnapshotting('rename');
    await expect(
      storage.local!(credentialOf('isolated')).move(join(project, 'a.txt'), join(sub(), 'a.txt')),
    ).rejects.toThrow();
    expect(existsSync(join(outside, 'a.txt'))).toBe(false);
  });

  it('移动的源一端：不把链接指向的目录里的同名文件挪进来', async () => {
    writeFileSync(join(sub(), 's.txt'), 'IN');
    writeFileSync(join(outside, 's.txt'), 'OUTSIDE');
    swapWhenSnapshotting('rename');
    await expect(
      storage.local!(credentialOf('isolated')).move(join(sub(), 's.txt'), join(project, 't.txt')),
    ).rejects.toThrow();
    expect(readFileSync(join(outside, 's.txt'), 'utf8')).toBe('OUTSIDE');
    expect(existsSync(join(project, 't.txt'))).toBe(false);
  });

  it('删除：不删链接指向的目录里的同名目录', async () => {
    mkdirSync(join(sub(), 'v'));
    mkdirSync(join(outside, 'v'));
    writeFileSync(join(outside, 'v', 'keep'), 'K');
    swapWhenSnapshotting('delete');
    await expect(storage.local!(credentialOf('isolated')).delete(join(sub(), 'v'))).rejects.toThrow();
    expect(readFileSync(join(outside, 'v', 'keep'), 'utf8')).toBe('K');
  });

  it('存储地址的删除：删的途中树里的目录被别的进程原子换成指到外面的链接，外面的文件一个都不少', async () => {
    for (let i = 0; i < 100; i++) writeFileSync(join(outside, `doc${i}`), 'K');
    // 一个进程在要删的目录里把 4 个装着文件的目录与 4 个指到 outside 的链接来回互换（renameatx_np 的 RENAME_SWAP，两个名字
    // 一直都在），备好了建 ready。删的途中碰不碰得上换的那一刻不定（跟随链接的删法一轮约三成碰上），跑 20 轮
    const script = [
      'my ($top, $out) = @ARGV; my $n = 4;',
      'for my $i (0..$n-1) { mkdir "$top/d$i"; for my $j (0..20) { open my $f, ">", "$top/d$i/f$j"; close $f } symlink($out, "$top/l$i") }',
      'open my $r, ">", "$top/ready"; close $r;',
      'my $end = time + 20; while (time < $end) { for my $i (0..$n-1) { syscall(488, -2, "$top/d$i\\0", -2, "$top/l$i\\0", 2) } }',
    ].join('\n');
    for (let round = 0; round < 20; round++) {
      const top = join(paths.tmp, `swap${round}`);
      mkdirSync(top);
      const swapper = spawn('/usr/bin/perl', ['-e', script, top, outside], { stdio: 'ignore' });
      try {
        await vi.waitFor(() => expect(existsSync(join(top, 'ready'))).toBe(true), { timeout: 5000, interval: 5 });
        // 删得完删不完看换的时机，不论：只看外面的文件
        await storage.delete(`tmp:/swap${round}`).catch(() => {});
      } finally {
        if (swapper.exitCode === null) {
          swapper.kill();
          await once(swapper, 'exit');
        }
      }
    }
    expect(readdirSync(outside)).toHaveLength(100);
  });

  it('只删空目录：不删链接指向的目录里的同名空目录', async () => {
    mkdirSync(join(sub(), 'e'));
    mkdirSync(join(outside, 'e'));
    swapWhenSnapshotting('rmdir');
    await expect(storage.local!(credentialOf('isolated')).rmdir(join(sub(), 'e'))).rejects.toThrow();
    expect(existsSync(join(outside, 'e'))).toBe(true);
  });

  it('只删空目录：判过之后换成链接的，不看链接指向的目录空不空', async () => {
    mkdirSync(join(sub(), 'e'));
    mkdirSync(join(outside, 'e'));
    writeFileSync(join(outside, 'e', 'keep'), 'K');
    // 整个换掉的判定取上级的真实路径：取到 sub 时换
    swapWhenJudging(sub(), sub(), outside);
    await expect(storage.local!(credentialOf('isolated')).rmdir(join(sub(), 'e'))).rejects.toMatchObject({
      code: 'ELOOP',
    });
  });

  it.each<[string, string, (files: LocalFiles) => Promise<unknown>]>([
    ['新写一个文件', 'n', files => files.writeFile(join(sub(), 'n'), 'IN')],
    ['覆写', 'x', files => files.writeFile(join(sub(), 'x'), 'IN')],
    ['建目录', 'n', files => files.mkdir(join(sub(), 'n'))],
    ['建几级目录', join('n', 'm'), files => files.mkdir(join(sub(), 'n', 'm'))],
    ['移动', '', files => files.move(join(project, 'a'), join(sub(), 'n'))],
  ])('%s，判的那一刻上级换成了链接：链接指向的目录不动', async (_name, target, change) => {
    writeFileSync(join(project, 'a'), 'IN');
    writeFileSync(join(sub(), 'x'), 'IN');
    writeFileSync(join(outside, 'x'), 'OUTSIDE');
    // 移动按整个换掉判：取的是上级的真实路径
    swapWhenJudging(join(sub(), target), sub(), outside);
    await expect(change(storage.local!(credentialOf('isolated')))).rejects.toThrow();
    expect(duringJudge).toBeUndefined();
    expect(readdirSync(outside)).toEqual(['x']);
    expect(readFileSync(join(outside, 'x'), 'utf8')).toBe('OUTSIDE');
  });

  describe('判的那一刻上级是指到别处的链接，判完又换了回来：碰的是判的那一处，受保护的碰不着', () => {
    const SECRET = 'SECRET'.padEnd(7777);
    const env = () => join(sub(), '.env');
    const hooks = () => join(sub(), '.git', 'hooks');
    let blinks = 0;
    /** 凭据取真实路径的那一刻 sub 是指到 decoy 的链接，取完换回来；only 只在判名叫它的那一项时 */
    const blinking = (only?: string) =>
      credentialOf('workspace', {}, async path => {
        if (only !== undefined && basename(path) !== only) return realOf(path, process.platform);
        renameSync(sub(), join(project, 'aside'));
        symlinkSync(join(project, 'decoy'), sub());
        try {
          return await realOf(path, process.platform);
        } finally {
          rmSync(sub());
          renameSync(join(project, 'aside'), sub());
          blinks++;
        }
      });
    beforeEach(() => {
      blinks = 0;
      const plain = join(project, 'plain');
      for (const dir of [join(hooks(), 'empty'), join(plain, 'hooks', 'empty'), join(project, 'decoy')])
        mkdirSync(dir, { recursive: true });
      writeFileSync(env(), SECRET);
      writeFileSync(join(hooks(), 'pre-commit'), 'HOOK');
      writeFileSync(join(plain, 'x'), 'plain');
      symlinkSync(join(plain, 'x'), join(project, 'decoy', '.env'));
      symlinkSync(plain, join(project, 'decoy', '.git'));
    });

    it.each<[string, (files: LocalFiles) => Promise<unknown>]>([
      ['读文件', files => files.readFile(env(), 'utf8')],
      ['读成流', async files => text(await files.createReadStream(env()))],
      ['取属性', files => files.stat(env())],
      ['取路径本身的信息', files => files.lstat(env())],
      ['写文件', files => files.writeFile(join(hooks(), 'pre-commit'), 'PWNED')],
      ['新建文件', files => files.writeFile(join(hooks(), 'post-merge'), 'PWNED')],
      ['移走', files => files.move(join(hooks(), 'pre-commit'), join(project, 'took'))],
      ['移进来', files => files.move(join(project, 'plain', 'x'), join(hooks(), 'post-merge'))],
      ['删除', files => files.delete(join(hooks(), 'pre-commit'))],
      ['删空目录', files => files.rmdir(join(hooks(), 'empty'))],
      ['建目录', files => files.mkdir(join(hooks(), 'made'))],
    ])('%s', async (_name, act) => {
      const got = await act(storage.local!(blinking())).catch(() => undefined);
      expect(blinks).toBeGreaterThan(0);
      expect(JSON.stringify(got) ?? '').not.toMatch(/SECRET|7777/);
      expect(readFileSync(join(hooks(), 'pre-commit'), 'utf8')).toBe('HOOK');
      expect(readdirSync(hooks()).sort()).toEqual(['empty', 'pre-commit']);
    });

    it('列目录，判到其中一项时：给的是判的那一处的大小', async () => {
      const entries = await storage.local!(blinking('.env')).list(sub());
      expect(blinks).toBeGreaterThan(0);
      expect(entries.map(({ name, size }) => [name, size])).toContainEqual(['.env', 'plain'.length]);
    });

    it('取路径本身的信息：路径、大小与链接的目标都是判的那一处的', async () => {
      const there = join(project, 'plain', 'hooks');
      writeFileSync(join(hooks(), 'note'), 'mine');
      writeFileSync(join(there, 'note'), 'there');
      symlinkSync('mine', join(hooks(), 'link'));
      symlinkSync('there', join(there, 'link'));
      const files = storage.local!(blinking());
      expect(await files.lstat(join(hooks(), 'note'))).toMatchObject({ path: join(there, 'note'), size: 5 });
      expect(await files.lstat(join(hooks(), 'link'))).toMatchObject({ path: join(there, 'link'), link: 'there' });
    });
  });

  it('改一段内容，算内容时上级换成了链接：不写到链接指向的目录里', async () => {
    writeFileSync(join(sub(), 'x'), 'IN');
    const edit = async () => {
      swapForLink(sub(), outside);
      return 'NEW';
    };
    await expect(storage.local!(credentialOf('isolated')).writeFile(join(sub(), 'x'), edit)).rejects.toThrow();
    expect(readdirSync(outside)).toEqual([]);
  });

  it('建目录：不建到链接指向的目录里', async () => {
    swapWhenSnapshotting('mkdir');
    await expect(storage.local!(credentialOf('isolated')).mkdir(join(sub(), 'n', 'm'))).rejects.toThrow();
    expect(existsSync(join(outside, 'n'))).toBe(false);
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
