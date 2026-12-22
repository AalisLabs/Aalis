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
  rmSync,
  statSync,
  symlinkSync,
  writeFileSync,
} from 'node:fs';
import type { FileHandle } from 'node:fs/promises';
import { createServer } from 'node:net';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import { checkpoint } from '../../packages/api-checkpoint/src/index.js';
import {
  type AccessTier,
  type ProtectedLists,
  type ReachCredential,
  type ReachInput,
  resolveReach,
} from '../../packages/api-reach/src/index.js';
import {
  type LocalFiles,
  type StorageService,
  storage as storageService,
} from '../../packages/api-storage/src/index.js';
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
/** 检查点替身收到的只读者，按收到的先后 */
let readers: Array<Pick<LocalFiles, 'stat' | 'createReadStream'>>;
/** 检查点替身收到改动时另做的一步（判过之后、落盘之前），收操作名 */
let duringSnapshot: ((op: string) => void) | undefined;
/** 凭据规整要判的路径时另做的一步（取过真实路径之后、判之前），收规整后的路径 */
let duringJudge: ((path: string) => void) | undefined;
/**
 * 系统调用的替身照真实实现做，另记下打开的文件、取过真实路径的路径与同时在途的查属性个数，查属性、列目录之后另做 after（收调用名
 * 与交给它的路径）：在视图的两个系统调用之间插进一步
 */
const fsCalls = vi.hoisted(() => ({
  after: undefined as ((call: 'stat' | 'readdir', path: string) => void) | undefined,
  /** 写文件之前另做的一步（抛错即这次写失败），收路径 */
  beforeWrite: undefined as ((path: string) => void) | undefined,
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
  readers = [];
  duringSnapshot = undefined;
  duringJudge = undefined;
  fsCalls.after = undefined;
  fsCalls.beforeWrite = undefined;
  fsCalls.opened = [];
  app.bind({ provide }).provide.use(checkpoint, {
    async beforeMutate(path: string, op: string, reader: (typeof readers)[number], toPath?: string) {
      mutations.push(toPath === undefined ? [path, op] : [path, op, toPath]);
      readers.push(reader);
      duringSnapshot?.(op);
      return () => void withdrawn.push([path, op]);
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
    '建目录没建成：还不在的各级撤回检查点的记录，已经在了的照留',
    async () => {
      const levels = [join(project, 'a'), join(project, 'a', 'b'), join(project, 'a', 'b', 'c')];
      // 三级都交过快照之后、落盘之前，最上面一级出现了，而且只读
      duringSnapshot = () => {
        if (mutations.length === 3) mkdirSync(levels[0], { mode: 0o555 });
      };
      try {
        await expect(storage.local!(credentialOf('isolated')).mkdir(levels[2])).rejects.toThrow('EACCES');
      } finally {
        chmodSync(levels[0], 0o755);
      }
      expect(mutations).toEqual(levels.map(path => [path, 'mkdir']));
      expect(withdrawn).toEqual(levels.slice(1).map(path => [path, 'mkdir']));
    },
  );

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
    expect(await credential.allows('read', target)).toBe(false);
    const files = storage.local!(credential);
    await files.writeFile(target, 'NEW');
    await files.move(join(project, 'link'), join(project, 'moved'));
    const [written, moved] = readers;
    expect((await written.stat(target)).size).toBe(3);
    expect(await text(await written.createReadStream(target))).toBe('NEW');
    for (const [reader, path] of [
      [moved, join(project, 'moved')],
      [written, join(outside, 'y.txt')],
      [written, join(data, 'secrets.yaml')],
    ] as const) {
      await expect(reader.stat(path)).rejects.toThrow('不能读');
      await expect(reader.createReadStream(path)).rejects.toThrow('不能读');
    }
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
    swapWhenSnapshotting('delete');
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
