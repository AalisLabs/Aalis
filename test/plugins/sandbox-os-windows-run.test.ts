import {
  chmodSync,
  mkdirSync,
  mkdtempSync,
  readdirSync,
  readlinkSync,
  realpathSync,
  renameSync,
  rmSync,
  symlinkSync,
  unlinkSync,
  writeFileSync,
} from 'node:fs';
import { connect } from 'node:net';
import { tmpdir } from 'node:os';
import { basename, delimiter, dirname, isAbsolute, join, resolve } from 'node:path';
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import type { ExecResult, SpawnHandle, SpawnOptions } from '../../packages/api-process/src/index.js';
import {
  foldsCase,
  type PathRule,
  REACH_CREDENTIAL,
  type ReachCredential,
  type SandboxPolicy,
} from '../../packages/api-reach/src/index.js';
import type { SandboxCommand, SandboxService } from '../../packages/api-sandbox/src/index.js';
import type { LifecycleCap, Provide } from '../../packages/core/src/index.js';
import sandboxOs from '../../packages/plugin-sandbox-os/src/index.js';
import { Mxc } from '../../packages/plugin-sandbox-os/src/windows.js';
import { fixedRef } from '../fixtures/service-ref.js';
import { deferred } from '../helpers/deferred.js';
import { plainPath } from '../helpers/plain-path.js';
import { silentLogger } from '../helpers/silent-logger.js';

// ════════════════════════════════════════════════════════════
// Windows 沙箱从插件的 spawn 到交给组件的请求、命令结束后盘上的样子。盘是本机的，组件换成替身：照真的一样从管道收请求两次，再替命令
// 动盘。组件拿到请求之后拦不拦得住在 sandbox-os-windows 里，只在 Windows 上跑
// ════════════════════════════════════════════════════════════

const here = process.platform;
const host = vi.hoisted(() => ({
  /** 没开开发人员模式的普通用户：建符号链接报没有权限，建目录联接不用权限 */
  plainUser: false,
  /** 开一处之前做的，参数是这一处在这条命令里第几次开；抛错就开不了 */
  opening: (_path: string, _nth: number): void => {},
  /** 每一处开过几次 */
  opens: new Map<string, number>(),
  /** 此刻开着的 */
  held: new Set<string>(),
  /** C 盘与网络上的 //server 放在哪个目录里 */
  disk: '',
  /** 系统打不开它本身的几项（unix socket 的文件这类）：列目录时报成链接，查它的属性报 EACCES */
  opaque: new Set<string>(),
  /** 查它、列它时系统报的错误码 */
  failing: new Map<string, string>(),
  /** 这个用户列不出、查得了属性的 */
  unlisted: new Set<string>(),
  /** 映射的网络盘符下的几处，真实的位置 */
  mapped: new Map<string, string>(),
  /** 列过的目录 */
  listed: [] as string[],
  /** 系统列出的盘 */
  volumes: [] as string[],
  /** 建过的管道 */
  pipes: [] as Array<{ readonly listening: boolean }>,
}));
vi.mock('@aalis/util-node-sandbox-windows', () => ({ launcherPath: () => '/zz-mxc/wxc-exec.exe' }));
/** 命名管道在别的系统上换成临时目录下的一个 socket */
const pipeOf = vi.hoisted(() => (name: string) => `${process.env.TMPDIR ?? '/tmp'}/zz-${name.slice(-12)}`);
vi.mock('node:net', async importOriginal => {
  const net = await importOriginal<typeof import('node:net')>();
  const createServer = (each: Parameters<typeof net.createServer>[1]) => {
    const server = net.createServer(each!);
    host.pipes.push(server);
    const listen = server.listen.bind(server);
    return Object.assign(server, { listen: (name: string, done: () => void) => listen(pipeOf(name), done) });
  };
  return { ...net, createServer };
});
vi.mock('node:fs', async importOriginal => {
  const fs = await importOriginal<typeof import('node:fs')>();
  const symlinkSync = (target: string, path: string, type?: string) => {
    if (host.plainUser && type !== 'junction')
      throw Object.assign(new Error(`EPERM: operation not permitted, symlink '${path}'`), { code: 'EPERM' });
    // Node 在 Windows 上先改写指向再交给系统：绝对的规整掉结尾的分隔符，相对的把斜杠换成反斜杠
    fs.symlinkSync(isAbsolute(target) ? resolve(target) : target.replaceAll('/', '\\'), path);
  };
  /** 里面有开着的文件的目录，Windows 不让改名 */
  const renameSync = (from: string, to: string) => {
    const at = plainPath(from);
    if ([...host.held].some(path => path.startsWith(`${at}/`) && fs.existsSync(path)))
      throw Object.assign(new Error(`EPERM: operation not permitted, rename '${from}'`), { code: 'EPERM' });
    fs.renameSync(from, to);
  };
  return { ...fs, symlinkSync, renameSync };
});
vi.mock('node:fs/promises', async importOriginal => {
  const fs = await importOriginal<typeof import('node:fs/promises')>();
  const onDisk = (path: string) => path.replace(/^(C:|\/?\/server)\//, `${host.disk}/`);
  const fail = (path: string) => {
    const code = host.failing.get(path);
    if (code) throw Object.assign(new Error(`${code}: '${path}'`), { code, path });
  };
  const readdir = async (path: string, options: object) => {
    host.listed.push(path);
    fail(path);
    if (host.unlisted.has(path)) throw Object.assign(new Error(`EPERM: scandir '${path}'`), { code: 'EPERM', path });
    return fs.readdir(onDisk(path), options);
  };
  const lstat = async (path: string, options: object) => {
    if (host.opaque.has(path)) throw Object.assign(new Error(`EACCES: lstat '${path}'`), { code: 'EACCES' });
    fail(path);
    return fs.lstat(onDisk(path), options);
  };
  const stat = (path: string, options: object) => fs.stat(onDisk(path), options);
  const realpath = async (path: string) =>
    host.mapped.get(path) ?? (await fs.realpath(onDisk(path))).replace(/^.*\/disk(\/|$)/, 'C:/');
  const open = async (path: string) => {
    const nth = (host.opens.get(path) ?? 0) + 1;
    host.opens.set(path, nth);
    host.opening(path, nth);
    const file = await fs.open(onDisk(path));
    host.held.add(path);
    const close = file.close.bind(file);
    return Object.assign(file, { close: () => close().finally(() => host.held.delete(path)) });
  };
  return { ...fs, readdir, lstat, stat, realpath, open };
});

/** 交给组件的请求里用到的 */
interface Request {
  readonly process: { readonly env: readonly string[] };
  readonly filesystem: Record<'readwritePaths' | 'readonlyPaths' | 'deniedPaths', string[]>;
  readonly processContainer: { readonly filesystem: { readonly enumeratePaths: string[] } };
}
const read = (pipe: string) =>
  new Promise<string>((resolve, reject) => {
    let text = '';
    connect(pipeOf(pipe))
      .on('data', chunk => {
        text += chunk;
      })
      .on('end', () => resolve(text))
      .on('error', reject);
  });

const DONE: ExecResult = { code: 0, signal: null, stdout: '', stderr: '' };
const handleOf = (result: Promise<ExecResult>): SpawnHandle => ({
  pid: undefined,
  stdout: null,
  stderr: null,
  pipes: [],
  kill: () => true,
  unref() {},
  wait: () => result,
});
let root = '';
/** 可写的根、根外、临时区、用户主目录 */
let [W, O, T, H] = ['', '', '', ''];
/** 每条命令交给组件的请求 */
let requests: Request[];
/** 插件启动时试跑的那一份 */
let tried: Request;
/** 组件收下请求之后做的；交回的叠在退出码 0、没有输出上 */
let act: () => unknown;
/** 组件从哪个目录起的 */
let startedIn: string | undefined;
let sandbox: SandboxService;
let activation: AbortController;
let disposers: Array<() => unknown>;

/** 起组件的那一步抛的错 */
let broken: Error | undefined;

const spawn = (cmd: string, args: readonly string[], { cwd }: SpawnOptions = {}): SpawnHandle => {
  const [pipe] = args;
  if (sandbox && broken) throw broken;
  startedIn = cwd;
  const result = (async () => {
    if (cmd.endsWith('mountvol.exe'))
      return { ...DONE, stdout: host.volumes.map(root => `\r\n        ${root}\r\n`).join('') };
    const [text] = [await read(pipe), await read(pipe)];
    const request = JSON.parse(text);
    if (!sandbox) {
      tried = request;
      return DONE;
    }
    requests.push(request);
    return { ...DONE, ...((await act()) as Partial<ExecResult> | undefined) };
  })();
  return handleOf(result);
};

const platform = Object.getOwnPropertyDescriptor(process, 'platform') as PropertyDescriptor;
const { getuid, execPath } = process;
beforeEach(async () => {
  root = realpathSync.native(mkdtempSync(join(tmpdir(), 'zz-winrun-')));
  [W, O, T, H] = ['w', 'out', 'tmp', 'home'].map(name => join(root, name));
  host.disk = join(root, 'disk');
  for (const dir of [W, O, T, H, host.disk]) mkdirSync(dir);
  requests = [];
  act = () => {};
  broken = undefined;
  Object.assign(host, { plainUser: false, opening: () => {}, pipes: [], listed: [], volumes: ['C:\\', 'D:\\'] });
  host.opens.clear();
  for (const each of [host.opaque, host.failing, host.unlisted, host.mapped]) each.clear();
  vi.stubEnv('HOME', H);
  vi.stubEnv('SystemRoot', '/zz-windows');
  Object.defineProperty(process, 'platform', { ...platform, value: 'win32' });
  // Windows 上没有它：目录是不是这个用户自己的无从看
  process.getuid = undefined;
  // 装着 Node 的目录是链接（有的 Node 版本管理器这样切换版本）
  symlinkSync(dirname(execPath), join(root, 'node'));
  process.execPath = join(root, 'node', basename(execPath));
  activation = new AbortController();
  disposers = [];
  sandbox = undefined!;
  const lifecycle: LifecycleCap = {
    id: sandboxOs.name,
    signal: activation.signal,
    onDispose: run => {
      disposers.push(run);
      return () => {};
    },
  };
  await sandboxOs.apply({
    processService: fixedRef({ spawn }),
    logger: fixedRef(silentLogger()),
    provide: fixedRef(((_: unknown, implementation: SandboxService) => {
      sandbox = implementation;
      return () => {};
    }) as unknown as Provide),
    lifecycle: fixedRef(lifecycle),
  } as never);
});
afterEach(async () => {
  activation.abort();
  for (const run of disposers) await run();
  // 不论起没起成，开着的都放开了，管道都关了
  expect([...host.held]).toEqual([]);
  expect(host.pipes.filter(({ listening }) => listening)).toEqual([]);
  Object.defineProperty(process, 'platform', platform);
  Object.assign(process, { getuid, execPath });
  vi.unstubAllEnvs();
  rmSync(root, { recursive: true, force: true });
});

const policy = (over: Partial<SandboxPolicy> = {}): SandboxPolicy => ({
  readDeny: [],
  write: [W, T],
  approvedWrite: [],
  writeDeny: [],
  alwaysDeny: [],
  network: 'off',
  unixSockets: [],
  dirs: [W],
  ...over,
});
const ENV: PathRule = { pattern: '/\\.env(\\.[^/]*)?(/|$)', byName: true };
const HUSKY: PathRule = { pattern: '/\\.husky(/|$)', byName: true };
const guarded = (over: Partial<SandboxPolicy> = {}) => policy({ readDeny: [ENV], writeDeny: [ENV, HUSKY], ...over });
/** 批过写、还没有的一处 */
const approving = (path: string) => policy({ write: [W, T, path], approvedWrite: [path] });

async function run(
  p: SandboxPolicy | (() => SandboxPolicy),
  over: Partial<SandboxCommand> = {},
  env: Record<string, string> = {},
) {
  const credential = Object.defineProperty(
    {
      platform: 'win32',
      sandboxPolicy: typeof p === 'function' ? p : () => p,
      processEnv: async () => ({ PATH: '', TMPDIR: T, ...env }),
      sessionTmp: T,
    },
    REACH_CREDENTIAL,
    { value: true },
  ) as unknown as ReachCredential;
  const command = { cmd: 'cmd.exe', args: ['/c', 'x'], verbatim: true, cwd: W, credential, ...over };
  return (await sandbox.spawn(command)).wait();
}
/** 最近一份请求里的几处，换回斜杠 */
const last = (kind: keyof Request['filesystem']) =>
  requests.at(-1)!.filesystem[kind].map(path => path.replaceAll('\\', '/'));
/** 系统的写法 */
const native = (path: string) => path.replaceAll('/', '\\');
const put = (path: string, text = 'old') => {
  mkdirSync(dirname(path), { recursive: true });
  writeFileSync(path, text);
  return path;
};

describe.runIf(foldsCase(here))('写法与盘上只差大小写的，是同一处', () => {
  it('受保护的路径：盖住，交出去的是盘上的写法', async () => {
    put(join(H, 'Documents', 'Private', 'k'));
    const rule = { path: join(H, 'documents', 'private') };
    await run(policy({ readWithin: [root], readDeny: [rule], writeDeny: [rule] }));
    expect(last('deniedPaths').filter(path => path.startsWith(root))).toEqual([join(H, 'Documents', 'Private')]);
  });

  it('工作区（登记之后上级目录改过大小写）：照样写得进，里面受保护的照样盖住', async () => {
    const env = put(join(root, 'Code', 'proj', '.env'));
    const recorded = join(root, 'code', 'proj');
    await run(guarded({ write: [recorded, T], dirs: [recorded] }), { cwd: recorded });
    expect(last('readwritePaths')).toContain(dirname(env));
    expect(last('deniedPaths')).toEqual([env]);
  });

  it.each([
    ['新文件', 'Report.txt', 'report.txt'],
    ['新文件的上级', 'Build/out.txt', 'build/out.txt'],
  ])('批准写的%s，命令建的时候写得不同：是批过的，不挪开', async (_, asked, made) => {
    act = () => void put(join(O, made));
    expect(await run(approving(join(O, asked)))).toMatchObject({ stderr: '' });
    expect(readdirSync(O)).toEqual([dirname(made) === '.' ? made : dirname(made)]);
  });

  it('批过写、还没有的，它的上级写得与盘上不同：交出去的是盘上的写法', async () => {
    await run(approving(join(root, 'OUT', 'new.txt')));
    expect(last('readwritePaths')).toContain(join(O, 'new.txt'));
  });

  it('文件工具写的、删掉的，写得与盘上不同', async () => {
    put(join(W, 'Sub', 'x'));
    const husky = join(W, 'Sub', '.husky');
    act = () => {
      const written = sandbox.expectWrite!(join(W, 'sub', '.HUSKY'));
      put(join(husky, 'a'));
      written();
    };
    expect(await run(guarded())).toMatchObject({ stderr: '' });
    // 事先就有的，文件工具删掉之后命令又建出来：算它建的
    act = () => {
      const removed = sandbox.expectWrite!(join(W, 'sub', '.HUSKY'));
      rmSync(husky, { recursive: true });
      removed();
      put(join(husky, 'b'));
    };
    expect(await run(guarded())).toMatchObject({ stderr: expect.stringContaining('.husky.blocked') });
  });

  it('文件工具把受保护的链接挪到根外，写得与盘上不同：不问，也不建回来', async () => {
    symlinkSync(O, join(W, '.husky'));
    act = () => {
      const [to, from] = [join(O, 'moved'), join(W, '.HUSKY')];
      const [arrived, left] = [sandbox.expectWrite!(to), sandbox.expectWrite!(from)];
      renameSync(from, to);
      arrived(from);
      left();
    };
    expect(await run(guarded())).toMatchObject({ stderr: '' });
  });

  it('文件工具在两个可写的根之间挪目录、挪根自己，根写得与盘上不同：里面命令新建的照问', async () => {
    const [root2, upper] = [join(O, 'lib'), (dir: string) => join(dirname(dir), basename(dir).toUpperCase())];
    mkdirSync(root2);
    const move = (from: string, to: string) => {
      const [arrived, left] = [sandbox.expectWrite!(to), sandbox.expectWrite!(from)];
      renameSync(from, to);
      arrived(from);
      left();
    };
    act = () => {
      put(join(W, 'src', '.husky', 'x'));
      move(join(upper(W), 'src'), join(root2, 'src'));
      move(upper(root2), join(W, 'lib'));
    };
    const { stderr } = await run(guarded({ write: [W, T, root2] }));
    expect(stderr).toContain(native(join(W, 'lib', 'src', '.husky')));
  });

  it('批过写、还没有的路径，命令建出来的只差大小写：上级里另建的照问', async () => {
    act = () => ['f', '.husky'].map(name => put(join(O, 'NEW', name)));
    const path = join(O, 'new', 'f');
    const { stderr } = await run(guarded({ write: [W, T, path], approvedWrite: [path] }));
    expect(stderr).toContain(native(join(O, 'NEW', '.husky')));
  });

  it('文件工具把受保护的目录移走，写得与盘上不同：命令在原处再建的照问', async () => {
    const husky = join(W, '.husky');
    put(join(husky, 'x'));
    act = () => {
      const [to, from] = [join(W, 'tools'), join(W, '.HUSKY')];
      const [arrived, left] = [sandbox.expectWrite!(to), sandbox.expectWrite!(from)];
      renameSync(from, to);
      put(join(husky, 'y'));
      arrived(from);
      left();
    };
    expect(await run(guarded())).toMatchObject({ stderr: expect.stringContaining(native(husky)) });
  });
});

it('文件工具给的路径是系统的写法：它写的不问；它在命令写得到的地方之间挪的，里面命令新建的照问', async () => {
  const [src, dst, husky] = [join(W, 'src'), join(W, 'dst'), join(W, '.husky')];
  act = () => {
    const written = sandbox.expectWrite!(native(husky));
    put(join(husky, 'x'));
    written();
    put(join(src, '.husky', 'x'));
    const moved = sandbox.expectWrite!(native(dst));
    renameSync(src, dst);
    moved(native(src));
  };
  await run(guarded());
  expect([readdirSync(W).sort(), readdirSync(dst)]).toEqual([['.husky', 'dst'], ['.husky.blocked']]);
});

it('文件工具从命令写不进的地方移进来的目录（受保护的目录里的，读限在根里时根外的）：里面原有的不问，命令后来建的照问', async () => {
  put(join(W, '.husky', 'sub', '.vscode', 'x'));
  put(join(O, 'src', '.vscode', 'x'));
  act = async () => {
    host.listed.length = 0;
    for (const [from, to] of [
      [join(W, '.husky', 'sub'), join(W, 'a')],
      [join(O, 'src'), join(W, 'b')],
    ]) {
      const [arrived, left] = [sandbox.expectWrite!(to), sandbox.expectWrite!(from)];
      renameSync(from, to);
      arrived(from);
      left();
    }
    // 等它看完移进来的里面原来有什么
    await vi.waitFor(() => expect(host.listed).toEqual(expect.arrayContaining([join(W, 'a'), join(W, 'b')])));
    await new Promise(resolve => setTimeout(resolve, 50));
    put(join(W, 'b', 'new', '.vscode', 'x'));
  };
  const asked = vi.fn(async (_paths: readonly string[]) => true);
  const VSCODE: PathRule = { pattern: '/\\.vscode(/|$)', byName: true };
  await run(policy({ writeDeny: [HUSKY, VSCODE], readWithin: [W, T] }), { approveCreated: asked });
  expect(asked.mock.calls).toEqual([[[native(join(W, 'b', 'new', '.vscode'))]]]);
});

it('没批、挪开了的：规则按路径管，后起的见过原来那个，挪开之后一样写得进；它在里面新建的照问，文件工具把那里改了名也照问', async () => {
  const [husky, aside, tools] = ['.husky', '.husky.blocked', 'tools'].map(name => join(W, name));
  const [launched, ended] = [deferred(), deferred()];
  let later: Promise<ExecResult> | undefined;
  act = async () => {
    put(join(husky, 'x'));
    act = async () => {
      launched.resolve();
      await ended.promise;
      put(join(aside, 'sub', '.husky', 'y'));
      const [came, left] = [sandbox.expectWrite!(tools), sandbox.expectWrite!(aside)];
      renameSync(aside, tools);
      came(aside);
      left();
    };
    later = run(guarded());
    await launched.promise;
    host.listed.length = 0;
  };
  await run(guarded());
  // 等它看完挪开的那里原来有什么
  await vi.waitFor(() => expect(host.listed.some(dir => basename(dir) === '.husky.blocked')).toBe(true));
  await new Promise(resolve => setTimeout(resolve, 50));
  ended.resolve();
  expect(await later).toMatchObject({ stderr: expect.stringContaining(native(join(tools, 'sub', '.husky'))) });
});

it('用户主目录下的 AppData 不进去按名字找：别处的盖住，它里面的不管', async () => {
  put(join(H, 'AppData', 'Local', '.env'));
  const other = put(join(H, 'other', '.env'));
  await run(guarded());
  expect(last('deniedPaths')).toEqual([other]);
});

it('启动时试跑的那一份与真的用同样的：带着只列得出的一处（旧系统不认它），另起一次 Node（没有桌面会话时只有 cmd 起得来）', () => {
  expect(tried.processContainer.filesystem.enumeratePaths).toHaveLength(1);
  const node = realpathSync(execPath);
  // 读到了该读不到的，以 3 退出
  expect(tried.process.env.find(each => each.startsWith('SANDBOX_COMMAND='))).toContain(`&& exit 3 || "${node}" -v`);
  expect(tried.filesystem.readonlyPaths.map(path => path.replaceAll('\\', '/'))).toContain(dirname(node));
});

it('程序不在 PATH 上：cmd 的那句话是系统编码、读出来是乱码，换成写得清楚的', async () => {
  act = () => ({ code: 1, stderr: `'"git"' \uFFFD\uFFFD\r\n` });
  expect(await run(policy(), { cmd: 'git' })).toMatchObject({
    code: 1,
    stderr: expect.stringContaining('找不到程序 git'),
  });
});

it('系统目录不在里面找：SystemRoot 写成 C:\\WINDOWS、盘上是 C:\\Windows 时也认得', async () => {
  vi.stubEnv('SystemRoot', 'C:\\WINDOWS');
  vi.stubEnv('ProgramFiles', 'C:\\Program Files');
  const mxc = new Mxc({ spawn: vi.fn() }, { warn() {} }, activation.signal, 'x.exe');
  const toolchain = ['C:\\Windows\\System32', 'C:\\Windows', 'C:\\Program Files\\nodejs', 'C:\\tools'];
  const { surround } = mxc as unknown as { surround(given: object): Promise<{ areas: string[] }> };
  expect((await surround.call(mxc, { toolchain })).areas).toEqual(['C:/tools']);
});

it('读限在根里、git 装在 Program Files 以外（不用管理员的安装缺省这样）：PATH 里是它的 cmd，放开的是装着它的整个目录', async () => {
  const git = join(root, 'Programs', 'Git');
  mkdirSync(join(git, 'cmd'), { recursive: true });
  await run(policy({ readWithin: [W, T] }), {}, { PATH: join(git, 'cmd') });
  expect(last('readonlyPaths')).toContain(git);
});

it('读限在根里：PATH 里的一项经过可写的目录的不放；AppData 下的 bin 只放这一项本身，不放整个 AppData\\Local', async () => {
  symlinkSync(O, join(W, 'bin'));
  const data = join(H, 'AppData', 'Local');
  mkdirSync(join(data, 'bin'), { recursive: true });
  await run(policy({ readWithin: [W, T] }), {}, { PATH: [join(W, 'bin'), join(data, 'bin')].join(delimiter) });
  expect(last('readonlyPaths')).toContain(join(data, 'bin'));
  expect(last('readonlyPaths')).not.toContain(data);
  expect(last('readonlyPaths')).not.toContain(O);
});

describe('受保护的位置打不开', () => {
  it('这个用户没有权限的：命令照常起，请求里不写它（写了组件起不来），装着它的目录也不用开着', async () => {
    const [pg, env] = [join(W, 'data', 'pg'), put(join(W, 'data', 'cfg', '.env'))];
    mkdirSync(pg);
    chmodSync(pg, 0);
    chmodSync(env, 0);
    expect(await run(guarded())).toMatchObject({ code: 0, stderr: '' });
    expect(last('deniedPaths')).toEqual([]);
    chmodSync(pg, 0o700);
  });

  it.each([
    ['默认可读', false],
    ['读限在根里', true],
  ])('盘根下的一级文件夹这个用户只许经过、列不出，里面的主目录是他的（%s）：主目录照样读得到、列得出', async (_, limited) => {
    const project = 'C:/homes/alice/proj';
    mkdirSync(join(host.disk, 'homes', 'alice', 'proj'), { recursive: true });
    host.unlisted.add('C:/homes');
    host.opening = path => {
      if (path === 'C:/homes') throw Object.assign(new Error(`EPERM: open '${path}'`), { code: 'EPERM' });
    };
    const write = [project, T];
    await run(policy({ write, dirs: [project], ...(limited && { readWithin: write }) }), { cwd: project });
    const { filesystem, processContainer } = requests.at(-1)!;
    const seen = [...filesystem.readonlyPaths, ...processContainer.filesystem.enumeratePaths];
    expect(seen.filter(path => path.startsWith('C:\\homes'))).toEqual(['C:\\homes\\alice']);
  });

  it('同步盘里没取下来、同步程序又没开着的（读过一次之后，打开就报 UNKNOWN）：照样写进请求，只是不去开着它，上级靠别的开着', async () => {
    const [away, env] = [put(join(W, 'a', 'b', '.env')), put(join(W, 'a', '.env'))];
    host.opening = path => {
      if (path === away) throw Object.assign(new Error(`UNKNOWN: unknown error, open '${path}'`), { code: 'UNKNOWN' });
    };
    act = () => expect([...host.held]).toEqual([env]);
    expect(await run(guarded())).toMatchObject({ code: 0, stderr: '' });
    expect(last('deniedPaths').sort()).toEqual([env, away]);
  });

  const busy = () => Object.assign(new Error('EBUSY: resource busy or locked'), { code: 'EBUSY' });

  it('正被别的程序独占着的：不执行，写明是哪一处', async () => {
    const env = put(join(W, 'data', '.env'));
    host.opening = path => {
      if (path === env) throw busy();
    };
    await expect(run(guarded())).rejects.toThrow(env.replaceAll('/', '\\'));
    expect(requests).toEqual([]);
  });

  it('正被别的程序独占着、请求里用不着写的：不碍事', async () => {
    mkdirSync(join(host.disk, 'busy', 'a'), { recursive: true });
    mkdirSync(join(host.disk, 'homes', 'proj'), { recursive: true });
    host.opening = path => {
      if (path === 'C:/homes/other') throw busy();
    };
    mkdirSync(join(host.disk, 'homes', 'other'));
    const project = 'C:/homes/proj';
    expect(await run(policy({ write: [project, T], dirs: [project] }), { cwd: project })).toMatchObject({ code: 0 });
  });

  it('查的时候打得开、要开着的时候打不开了：不执行，原因照写', async () => {
    const env = put(join(W, 'data', '.env'));
    host.opening = (path, nth) => {
      if (path === env && nth % 2 === 0) throw busy();
    };
    await expect(run(guarded())).rejects.toThrow('EBUSY');
    expect(requests).toEqual([]);
  });
});

it('各个盘照读：盘根的授权传不到里面的文件夹，逐个写上，直接在根下的文件与链接不用写；打不开的盘（没放盘的光驱、锁着的加密盘）不写', async () => {
  for (const dir of ['Users/a', 'data', '.env']) mkdirSync(join(host.disk, dir), { recursive: true });
  put(join(host.disk, 'pagefile.sys'));
  symlinkSync(join(host.disk, 'Users'), join(host.disk, 'Documents and Settings'));
  await run(guarded());
  // 会话的目录不在 C 盘上，它的各级上级另写
  const onDisk = last('readonlyPaths').filter(path => path.startsWith('C:'));
  expect(onDisk).toEqual(['C:/', 'C:/Users', 'C:/data']);
  expect(last('deniedPaths')).toEqual(['C:/.env']);
});

it('工作区是整个盘，读也限在里面：盘根与它里面的文件夹都写成可写', async () => {
  mkdirSync(join(host.disk, 'code', 'a'), { recursive: true });
  await run(policy({ readWithin: ['C:\\', T], write: ['C:\\', T], dirs: ['C:\\'] }), { cwd: T });
  expect(last('readwritePaths')).toEqual(expect.arrayContaining(['C:/', 'C:/code']));
});

describe('目录里有系统打不开它本身的一项（unix socket 的文件这类）：只跳过它', () => {
  const opaque = (path: string) => {
    mkdirSync(dirname(path), { recursive: true });
    symlinkSync('nowhere', path);
    host.opaque.add(path);
  };

  it('旁边受保护的照样盖住、只读，下级目录不整个盖住，命令新建的照问', async () => {
    const env = put(join(W, '.env'));
    const husky = join(W, '.husky');
    put(join(W, 'src', 'main.ts'));
    for (const dir of [W, join(W, 'src')]) opaque(join(dir, 'app.sock'));
    act = () => void put(join(husky, 'pre-commit'));
    const asked = vi.fn(async (_paths: readonly string[]) => true);
    await run(guarded(), { approveCreated: asked });
    expect(last('deniedPaths')).toEqual([env]);
    expect(asked).toHaveBeenCalledTimes(1);
    await run(guarded());
    expect(last('readonlyPaths')).toContain(husky);
  });

  it('直接在用户主目录里：主目录下的工作区照样读写得到', async () => {
    const proj = join(H, 'proj');
    put(join(proj, 'a.txt'));
    opaque(join(H, 'agent.sock'));
    await run(guarded({ write: [proj, T], dirs: [proj] }), { cwd: proj });
    expect([last('readwritePaths').includes(proj), last('deniedPaths')]).toEqual([true, []]);
  });
});

it('会话的目录与可写的目录里盖住的目录写成列得出，里面又放行了一处的、旁边的也一样；盖住的文件与别处的整个盖住', async () => {
  const [env, open] = [put(join(W, '.env.local')), put(join(W, '.env', 'local', 'a'))];
  for (const at of [join(W, '.env', 'prod'), join(O, 'shut')]) put(join(at, 'b'));
  const except = [{ path: open }];
  const readDeny = [{ ...ENV, except }, { path: join(O, 'shut') }];
  // 只看不写的命令里会话的目录不在可写的根里；批过写的不是会话的目录
  for (const [dirs, readOnly] of [[[W], undefined], [[W], true], [[]]] as const) {
    await run(policy({ readDeny, writeDeny: [ENV], dirs }), { readOnly });
    const { enumeratePaths } = requests.at(-1)!.processContainer.filesystem;
    expect(enumeratePaths).toContain(native(join(W, '.env')));
    expect(last('readonlyPaths')).toContain(open);
    expect(last('deniedPaths').sort()).toEqual([join(O, 'shut'), env].sort());
  }
});

it('盖住的目录里又放开了一处（默认工作区与会话临时区这样）：它里面看得到有什么、读不了内容，经过的各级里别的文件夹照旧整个盖住', async () => {
  const on = (path: string) => join(host.disk, path);
  const dirs = ['ws/src', 'tmp/sessions/mine', 'state/deep', 'tmp/pdf-1', 'tmp/sessions/other/deep'];
  for (const dir of dirs) mkdirSync(on(`data/${dir}`), { recursive: true });
  put(on('data/k.yaml'));
  symlinkSync(on('data/state'), on('data/link'));
  const [ws, mine] = ['C:/data/ws', 'C:/data/tmp/sessions/mine'];
  const data = { path: 'C:/data', except: [{ path: ws }, { path: mine }] };
  await run(policy({ readDeny: [data], writeDeny: [data], write: [ws, mine], dirs: [ws] }), { cwd: ws });
  const { enumeratePaths } = requests.at(-1)!.processContainer.filesystem;
  expect(enumeratePaths).toEqual(['C:\\data']);
  expect(last('deniedPaths')).toEqual(['C:/data/state', 'C:/data/tmp/pdf-1', 'C:/data/tmp/sessions/other']);
  expect(last('readwritePaths')).toEqual([mine, ws]);
});

it('读限在根里：放开的各处往上每一级都看得到有什么、读不了内容，各级里别的文件夹整个盖住；列不出的那一级不管，照样执行', async () => {
  for (const dir of ['code/a/src', 'code/b', 'home']) mkdirSync(join(host.disk, dir), { recursive: true });
  put(join(host.disk, 'code', 'package.json'));
  const isolated = policy({ readWithin: ['C:/code/a', T], write: ['C:/code/a', T], dirs: ['C:/code/a'] });
  await run(isolated, { cwd: 'C:/code/a' });
  const { enumeratePaths } = requests.at(-1)!.processContainer.filesystem;
  expect(enumeratePaths).toEqual(expect.arrayContaining(['C:\\', 'C:\\code']));
  expect(enumeratePaths).not.toContain('C:\\code\\a');
  expect(last('deniedPaths')).toEqual(expect.arrayContaining(['C:/code/b', 'C:/home']));
  expect(last('readwritePaths')).toContain('C:/code/a');

  host.failing.set('C:/code', 'EPERM');
  expect(await run(isolated, { cwd: 'C:/code/a' })).toMatchObject({ code: 0, stderr: '' });
});

it('可写的根在清单里另有一种经链接的写法（数据目录是链接时这样）：每条命令前后各只找它一遍', async () => {
  const [real, link] = [join(root, 'big'), join(root, 'data')];
  const work = join(real, 'ws');
  put(join(work, 'src', 'a.ts'));
  symlinkSync(real, link);
  const rules = [link, real].map(path => ({ path, except: [{ path: join(path, 'ws') }] }));
  await run(policy({ readDeny: rules, writeDeny: rules, write: [work, T], dirs: [work] }), { cwd: work });
  expect(host.listed.filter(path => path === join(work, 'src'))).toHaveLength(2);
});

describe('沙箱里进不去的工作目录：不执行，写明原因', () => {
  it('在网络位置，写成映射的盘符的也是：进去之后 cmd 会改到系统目录里跑', async () => {
    host.mapped.set('Z:/src', '\\\\server\\share\\src');
    for (const cwd of ['\\\\server\\share', 'Z:/src']) await expect(run(policy(), { cwd })).rejects.toThrow('网络位置');
    expect(requests).toEqual([]);
  });

  it('读不到的：在受保护的目录里，在读得到的范围以外；只列得出的那几级进得去', async () => {
    const shut = join(H, '.ssh');
    mkdirSync(shut);
    const rule = { path: shut };
    const sealed = policy({ readDeny: [rule], writeDeny: [rule] });
    await expect(run(sealed, { cwd: shut })).rejects.toThrow('读不到');
    await expect(run(policy({ readWithin: [W, T] }), { cwd: O })).rejects.toThrow('读不到');
    expect(requests).toEqual([]);
    for (const dir of ['ws', 'state']) mkdirSync(join(host.disk, 'data', dir), { recursive: true });
    const data = { path: 'C:/data', except: [{ path: 'C:/data/ws' }] };
    const partly = policy({ readDeny: [data], write: ['C:/data/ws', T], dirs: ['C:/data/ws'] });
    await run(partly, { cwd: 'C:/data' });
    await expect(run(partly, { cwd: 'C:/data/state' })).rejects.toThrow('读不到');
    expect(requests).toHaveLength(1);
  });
});

describe('一处查不成：断开的网络共享、正在取的同步盘报的多半是 UNKNOWN（系统的错误码在 Node 里没有对应的）', () => {
  it.each([
    'UNKNOWN',
    'ECONNRESET',
    'ECONNABORTED',
    'ECONNREFUSED',
    'ENETUNREACH',
    'EHOSTUNREACH',
    'ETIMEDOUT',
  ])('报 %s 的附加目录：跳过它，别处的命令照常', async code => {
    const share = '//server/share';
    host.failing.set(share, code);
    const env = put(join(W, '.env'));
    expect(await run(guarded({ write: [W, T, share], dirs: [W, share] }))).toMatchObject({ code: 0, stderr: '' });
    expect([last('deniedPaths'), last('readwritePaths').includes(share)]).toEqual([[env], false]);
  });

  it('本机的盘报 ETIMEDOUT：是磁盘出错，不执行，原因照写', async () => {
    host.failing.set(join(W, 'bad'), 'ETIMEDOUT');
    mkdirSync(join(W, 'bad'));
    await expect(run(guarded())).rejects.toThrow('ETIMEDOUT');
  });

  it('命令结束后列不出一个目录：别处新建的照样查得出', async () => {
    const dist = join(W, 'dist');
    mkdirSync(dist);
    act = () => {
      put(join(W, '.husky', 'pre-commit'));
      host.failing.set(dist, 'UNKNOWN');
    };
    expect(await run(guarded())).toMatchObject({ stderr: expect.stringContaining('.husky.blocked') });
  });
});

it('PATH 里在网络位置的：不进去找，沙箱里读不到它；读限在根里时它放得开，照找', async () => {
  const tools = join(host.disk, 'tools');
  mkdirSync(tools);
  host.mapped.set(tools, '\\\\server\\tools');
  // 这里的 join 把开头的两条斜杠并成一条
  const looked = () => host.listed.includes('/server/tools');
  await run(guarded(), {}, { PATH: tools });
  expect(looked()).toBe(false);
  await run(guarded({ readWithin: [W, T] }), {}, { PATH: tools });
  expect(looked()).toBe(true);
});

it('附加目录在网络位置的，读限在根里：它往上各级不列，列一次可能要等很久', async () => {
  mkdirSync(join(host.disk, 'share', 'proj'), { recursive: true });
  const roots = [W, T, '//server/share/proj'];
  host.mapped.set('//server/share/proj', '\\\\server\\share\\proj');
  await run(guarded({ readWithin: roots, write: roots, dirs: roots }));
  expect(last('readwritePaths')).toContain('//server/share/proj');
  expect(host.listed.filter(path => /^\/+server\/share\/?$/.test(path))).toEqual([]);
});

it('找到之后、起之前没了的：重新找；别的读盘错误：不执行，原因照写', async () => {
  const env = put(join(W, 'data', '.env'));
  host.opening = (path, nth) => {
    if (path === env && nth === 1) rmSync(env);
  };
  await run(guarded());
  expect(last('deniedPaths')).toEqual([]);
  put(env);
  host.opens.clear();
  host.opening = (path, nth) => {
    if (path === env && nth === 1) throw new Error('EIO: i/o error');
  };
  await expect(run(guarded())).rejects.toThrow('EIO');
  expect(requests).toHaveLength(1);
});

it('逐处开着的途中有一处换成了另一个：重新找，按新的起', async () => {
  const [first, second] = [put(join(W, 'a', 'b', '.env')), put(join(W, 'c', '.env'))];
  host.opening = (path, nth) => {
    if (path === second && nth === 2) renameSync(dirname(first), join(W, 'a', 'moved'));
    if (path === second && nth === 2) renameSync(dirname(second), join(W, 'd'));
  };
  act = () => expect([...host.held].sort()).toEqual([join(W, 'a', 'moved', '.env'), join(W, 'd', '.env')]);
  await run(guarded());
  expect(last('deniedPaths')).toEqual([join(W, 'a', 'moved', '.env'), join(W, 'd', '.env')]);
  expect(requests).toHaveLength(1);
});

it('会话的目录写不得的：命令挪不动里面的目录，盖住的也不用开着，别的程序照样存得了它', async () => {
  const env = put(join(W, 'd', '.env'));
  act = () => expect([...host.held]).toEqual([]);
  expect(await run(guarded({ write: [T] }))).toMatchObject({ code: 0, stderr: '' });
  expect(last('deniedPaths')).toEqual([env]);
});

it('正要起的时候档位改了：不照改之前的起', async () => {
  put(join(W, 'data', '.env'));
  let now = guarded();
  host.opening = (_, nth) => {
    if (nth === 2) now = policy();
  };
  await run(() => now);
  expect(requests).toHaveLength(1);
  expect(last('deniedPaths')).toEqual([]);
});

it('装着的受保护的项是链接的目录：命令照常起，链接指到的地方不开着', async () => {
  mkdirSync(join(O, 'hooks'));
  mkdirSync(join(W, 'pkg'));
  symlinkSync(join(O, 'hooks'), join(W, 'pkg', '.husky'));
  act = () => expect([...host.held]).toEqual([]);
  expect(await run(guarded())).toMatchObject({ code: 0, stderr: '' });
  // 链接打开的是它指到的地方，规则也按那里算
  expect(last('readonlyPaths')).not.toContain(join(W, 'pkg', '.husky'));
});

it('请求里有命令的环境变量：组件读完管道就关了，命令跑着时谁也连不上；组件不从命令写得进的目录里起', async () => {
  act = () => expect(host.pipes.filter(({ listening }) => listening)).toEqual([]);
  await run(guarded());
  expect(startedIn).toBe('/zz-mxc');
});

it('起组件时出错：照样抛出来，开着的与管道都收回', async () => {
  put(join(W, 'data', '.env'));
  broken = new Error('spawn EAGAIN');
  await expect(run(guarded())).rejects.toThrow('spawn EAGAIN');
});

it.each([
  ['不在', () => join(W, 'gone')],
  ['是文件', () => put(join(W, 'file'))],
  ['不在，所在的盘也拔掉了', () => 'E:\\proj'],
])('工作目录%s：不执行（组件不报错，会把命令放到系统目录里跑）', async (_, cwd) => {
  await expect(run(policy(), { cwd: cwd() })).rejects.toThrow('不在，没有执行');
  expect(requests).toEqual([]);
});

describe.each([
  ['带结尾的分隔符（mklink /J 照原样存）', () => `${join(O, 'hooks')}/`],
  ['相对的、写成斜杠（git 检出的）', () => '../out/hooks'],
])('链接的指向%s，两条命令同时在跑，先结束的那条恢复了它', (_, target) => {
  let husky = '';
  let replace: () => void;
  beforeEach(async () => {
    husky = join(W, '.husky');
    mkdirSync(join(O, 'hooks'));
    const { symlinkSync: asWritten } = await vi.importActual<typeof import('node:fs')>('node:fs');
    asWritten(target(), husky);
    replace = () => {
      unlinkSync(husky);
      put(join(husky, 'pre-commit'));
    };
  });

  it('没动过它的另一条不再挪开它', async () => {
    const [launched, ended] = [deferred(), deferred()];
    let other: Promise<ExecResult> | undefined;
    act = async () => {
      act = async () => {
        launched.resolve();
        await ended.promise;
      };
      other = run(guarded());
      await launched.promise;
      replace();
    };
    expect((await run(guarded())).stderr).toContain('换回原来的链接');
    ended.resolve();
    await other;
    expect(readdirSync(W).sort()).toEqual(['.husky', '.husky.blocked']);
  });

  it('另一条已经查出它换过、正在问人：答了不留，认得出已经恢复了', async () => {
    const [asked, restored] = [deferred(), deferred()];
    let other: Promise<ExecResult> | undefined;
    act = async () => {
      act = replace;
      const approveCreated = async () => {
        asked.resolve();
        await restored.promise;
        return false;
      };
      other = run(guarded(), { approveCreated });
      await asked.promise;
    };
    expect((await run(guarded())).stderr).toContain('换回原来的链接');
    restored.resolve();
    expect((await other)!.stderr).not.toContain('没能恢复');
    expect(readdirSync(W).sort()).toEqual(['.husky', '.husky.blocked']);
  });
});

it.each([
  ['盘根这个用户列不出', () => host.failing.set('C:/', 'EPERM')],
  ['系统没列出这个盘', () => host.volumes.shift()],
])('会话的目录所在的盘，%s：它的各级上级照旧读得到，盖住的照旧盖住', async (_, arrange) => {
  arrange();
  for (const name of ['group/proj', 'other', 'secret']) mkdirSync(join(host.disk, 'work', name), { recursive: true });
  const project = 'C:/work/group/proj';
  await run(policy({ write: [project, T], dirs: [project], readDeny: [{ path: 'C:/work/secret' }] }), { cwd: project });
  expect(last('readonlyPaths')).toContain('C:/work');
  expect(last('readwritePaths')).toContain(project);
  expect(last('deniedPaths')).toEqual(['C:/work/secret']);
});

it.each([
  ['读不得的清单里写着一整个盘', false, () => policy({ readDeny: [{ path: 'C:/' }] })],
  ['附加目录是盘根', true, () => policy({ dirs: [W, 'C:/'] })],
] as const)('%s，这个用户又列不出盘根：照样执行，盘根照策略放不放读', async (_, readable, make) => {
  host.unlisted.add('C:/');
  expect(await run(make())).toMatchObject({ code: 0, stderr: '' });
  expect(last('readonlyPaths').includes('C:/')).toBe(readable);
});

it.each([
  ['只读档', false, {}],
  ['只看不写的命令', true, { readOnly: true } as const],
])('会话的目录在系统没列出的盘上，%s：读得到它，在里面照常执行', async (_, writable, over) => {
  host.volumes.shift();
  const project = 'C:/work/group/proj';
  mkdirSync(join(host.disk, 'work', 'group', 'proj'), { recursive: true });
  await run(policy({ write: writable ? [project, T] : [T], dirs: [project] }), { cwd: project, ...over });
  expect(last('readonlyPaths')).toContain('C:/work');
  expect(last('readwritePaths')).toEqual([T]);
});

it('命令另加的环境变量与原有的只差大小写：以命令的为准，不两份都交；写成不设的不交', async () => {
  const given = { Java_Home: 'C:\\old', ARG_TEXT: 'old' };
  await run(policy(), { env: { JAVA_HOME: 'C:\\mine', ARG_text: undefined } }, given);
  expect(requests[0].process.env.filter(each => /^(java_home|arg_text)=/i.test(each))).toEqual(['JAVA_HOME=C:\\mine']);
});

it('组件自己没起来：写明命令没有执行；命令自己输出了差不多的样子的照原样', async () => {
  const failed = { code: 0xffffffff, stderr: '\n{"error":{"code":"backend_error","message":"0x80070005"}}\n' };
  act = () => failed;
  expect((await run(policy())).stderr).toBe('[沙箱没起来，命令没有执行：0x80070005]');
  for (const ended of [
    { ...failed, code: 0 },
    { ...failed, stdout: '建好了' },
    { ...failed, stderr: '{"error":{"message":"quota exceeded"}}' },
  ]) {
    act = () => ended;
    expect(await run(policy())).toMatchObject(ended);
  }
});

it('只批了写、读也要批的：不执行，说明里的路径照 Windows 的写法', async () => {
  put(join(host.disk, 'secret', 'a.txt'));
  const target = 'C:\\secret\\a.txt';
  const only = policy({ readDeny: [{ path: 'C:\\secret' }], write: [W, T, target], approvedWrite: [target] });
  await expect(run(only)).rejects.toThrow(`${target}只批了写`);
});

describe('批过写、还没有的路径', () => {
  it('命令建出来的那一棵，结束后只找一遍', async () => {
    const at = join(O, 'a', 'b');
    act = () => put(join(at, 'x'));
    await run(approving(at));
    expect(host.listed.filter(dir => dir.endsWith('/out/a'))).toHaveLength(1);
  });

  it('放写的是最上面还没有的那一级，装着它的目录与旁边的都不写进请求：旁边有别的程序独占着的文件也不碍事', async () => {
    const busy = put(join(O, 'NTUSER.DAT'));
    host.opening = path => {
      if (path === busy) throw Object.assign(new Error('EBUSY: resource busy or locked'), { code: 'EBUSY' });
    };
    const approvedWrite = [join(O, 'new.txt'), join(O, 'a', 'b', 'c')];
    await run(policy({ write: [W, T, ...approvedWrite], approvedWrite }));
    expect(last('readwritePaths').sort()).toEqual([W, T, join(O, 'new.txt'), join(O, 'a')].sort());
  });

  it('连同上级建出来的：批的那一处不问，上级里另建的照问', async () => {
    const asked = vi.fn(async (_paths: readonly string[]) => false);
    act = () => [join('b', 'c'), 'side'].map(name => put(join(O, 'a', name)));
    const side = native(join(O, 'a', 'side'));
    const { stderr } = await run(approving(join(O, 'a', 'b', 'c')), { approveCreated: asked });
    expect(asked.mock.calls).toEqual([[[side]]]);
    expect(stderr).toContain(`${side} 改名为 ${side}.blocked`);
    expect(readdirSync(join(O, 'a')).sort()).toEqual(['b', 'side.blocked']);
  });

  it('读限在根里、装着它的目录读不到：上级里另建的受保护的照问', async () => {
    const path = join(O, 'a', 'f');
    act = () => ['f', '.husky'].map(name => put(join(O, 'a', name)));
    const { stderr } = await run(guarded({ readWithin: [W, T], write: [W, T, path], approvedWrite: [path] }));
    expect(stderr).toContain(native(join(O, 'a', '.husky')));
  });

  it('还没有的上级，命令拿链接顶替的：照没批的算；装着它的目录里别的程序新建的不管', async () => {
    act = () => {
      symlinkSync(W, join(O, 'a'));
      put(join(O, 'side'));
    };
    expect(await run(approving(join(O, 'a', 'b')))).toMatchObject({ stderr: expect.stringContaining('a.blocked') });
    expect(readdirSync(O).sort()).toEqual(['a.blocked', 'side']);
  });

  it('命令跑着时文件工具在里面写受保护的：不问', async () => {
    act = () => {
      const written = sandbox.expectWrite!(join(O, 'a', '.husky'));
      put(join(O, 'a', '.husky', 'x'));
      written();
    };
    const [write, approvedWrite] = [[W, T, join(O, 'a')], [join(O, 'a')]];
    expect(await run(guarded({ write, approvedWrite }))).toMatchObject({ stderr: '' });
  });

  it('先起的命令在里面新建又删掉的，后起的看到过：后起的在原处再建照问', async () => {
    const x = join(O, 'a', '.husky', 'x');
    const [launched, ended] = [deferred(), deferred()];
    let later: Promise<ExecResult> | undefined;
    act = async () => {
      put(x);
      act = async () => {
        launched.resolve();
        await ended.promise;
        put(x);
      };
      later = run(guarded({ write: [W, T, O], dirs: [W, O] }));
      await launched.promise;
      rmSync(dirname(x), { recursive: true });
    };
    await run(guarded({ write: [W, T, join(O, 'a')], approvedWrite: [join(O, 'a')] }));
    ended.resolve();
    expect(await later).toMatchObject({ stderr: expect.stringContaining('.husky.blocked') });
  });

  it('最上面还没有的那一级自己就受保护，先起的命令把它建成链接又删掉，后起的看到过：后起的在原处另建的挪开，先起的那个不建回来', async () => {
    const husky = join(O, '.husky');
    const x = join(husky, 'x');
    const [launched, ended] = [deferred(), deferred()];
    let later: Promise<ExecResult> | undefined;
    act = async () => {
      symlinkSync(W, husky);
      act = async () => {
        launched.resolve();
        await ended.promise;
        symlinkSync(T, husky);
      };
      later = run(guarded({ write: [W, T, O], dirs: [W, O] }));
      await launched.promise;
      unlinkSync(husky);
    };
    const writeDeny = [ENV, { ...HUSKY, except: [{ path: x }] }];
    await run(policy({ writeDeny, write: [W, T, x], approvedWrite: [x] }));
    ended.resolve();
    expect(await later).toMatchObject({ stderr: expect.not.stringContaining('原来') });
    expect(readdirSync(O)).toEqual(['.husky.blocked']);
  });

  it('最上面还没有的那一级自己就受保护，先起的命令按批准在里面建了又整个删掉，后起的看到过：后起的在原处拿链接顶替的挪开', async () => {
    const husky = join(O, '.husky');
    const x = join(husky, 'x');
    const [launched, ended] = [deferred(), deferred()];
    let later: Promise<ExecResult> | undefined;
    act = async () => {
      put(x);
      act = async () => {
        launched.resolve();
        await ended.promise;
        symlinkSync(T, husky);
      };
      later = run(guarded({ write: [W, T, O], dirs: [W, O] }));
      await launched.promise;
      rmSync(husky, { recursive: true });
    };
    const writeDeny = [ENV, { ...HUSKY, except: [{ path: x }] }];
    await run(policy({ writeDeny, write: [W, T, x], approvedWrite: [x] }));
    ended.resolve();
    expect(await later).toMatchObject({ stderr: expect.stringContaining('.husky.blocked') });
    expect(readdirSync(O)).toEqual(['.husky.blocked']);
  });

  it('找好之后、起之前有了的：重新找，里面受保护的不放写', async () => {
    const env = put(join(W, '.env'));
    const husky = join(O, 'a', '.husky');
    put(join(O, 'made', '.husky', 'x'));
    host.opening = (path, nth) => {
      if (path === env && nth === 1) renameSync(join(O, 'made'), join(O, 'a'));
    };
    const [write, approvedWrite] = [[W, T, join(O, 'a')], [join(O, 'a')]];
    await run(guarded({ write, approvedWrite }));
    expect(requests).toHaveLength(1);
    expect(last('readwritePaths')).toContain(join(O, 'a'));
    expect(last('readonlyPaths')).toContain(husky);
  });

  it('装着它的目录换成了链接的：不放', async () => {
    symlinkSync(W, join(O, 'link'));
    await run(approving(join(O, 'link', 'a', 'b')));
    expect(last('readwritePaths').sort()).toEqual([T, W].sort());
  });
});

describe('没批的恢复原样', () => {
  const husky = () => join(W, '.husky');
  const hooks = () => join(O, 'hooks');
  beforeEach(() => {
    mkdirSync(hooks());
    symlinkSync(hooks(), husky());
  });
  const said = async () => {
    host.plainUser = true;
    return (await run(policy({ writeDeny: [HUSKY] }))).stderr;
  };

  it('指到目录的联接被删掉、换掉了：普通用户也建得回来', async () => {
    act = () => unlinkSync(husky());
    expect(await said()).toContain(`${native(husky())} 换回原来的链接`);
    act = () => {
      unlinkSync(husky());
      put(join(husky(), 'pre-commit'));
    };
    expect(await said()).toContain(
      `${native(husky())} 换回原来的链接，换上去的改名为 ${native(join(W, '.husky.blocked'))}`,
    );
    expect([readdirSync(W).sort(), readlinkSync(husky())]).toEqual([['.husky', '.husky.blocked'], hooks()]);
  });

  it('装着它的目录路径太长、占不住，命令删掉重建、换了大小写：认作同一处，只问一次，联接建回来', async () => {
    const upper = join(W, 'x'.repeat(250));
    const pkg = join(upper, 'Pkg');
    mkdirSync(pkg, { recursive: true });
    symlinkSync(hooks(), join(pkg, '.husky'));
    const again = join(upper, foldsCase(here) ? 'pkg' : 'Pkg');
    act = () => {
      expect([...host.held]).toEqual([]);
      rmSync(pkg, { recursive: true });
      put(join(again, '.Husky', 'pre-commit'));
    };
    const asked = vi.fn(async (_paths: readonly string[]) => false);
    await run(policy({ writeDeny: [HUSKY] }), { approveCreated: asked });
    expect(asked.mock.calls).toEqual([[[native(join(again, '.Husky'))]]]);
    expect(readdirSync(again).sort()).toEqual(['.Husky', '.Husky.blocked']);
    expect(readlinkSync(join(again, '.Husky'))).toBe(hooks());
  });

  it.each([
    ['相对的', () => join('..', 'out', 'hooks')],
    ['相对的，从本进程的工作目录算恰好是一个目录', () => 'packages'],
    ['指到文件的', () => put(join(O, 'file'))],
  ])('建不回来的（%s）：写明换上去的挪到了哪里、链接原来指向哪里', async (_, target) => {
    const to = target();
    unlinkSync(husky());
    symlinkSync(to, husky());
    act = () => {
      unlinkSync(husky());
      put(husky());
    };
    const text = await said();
    expect(readdirSync(W)).toEqual(['.husky.blocked']);
    for (const each of ['.husky.blocked', to, 'EPERM']) expect(text).toContain(each);
  });

  it('建不回来的，别的没批的又多过逐处写的上限：它排在前面，写得出原来指向哪里', async () => {
    unlinkSync(husky());
    symlinkSync(join('..', 'zz-target'), husky());
    act = () => {
      unlinkSync(husky());
      for (let i = 10; i < 40; i++) put(join(W, `+${i}`, '.husky', 'x'));
    };
    const text = await said();
    for (const each of ['另有', join('..', 'zz-target')]) expect(text).toContain(each);
  });
});

it('没批的目录正被后起的命令开着里面的文件，挪不开：写明没能恢复；后起的结束时再问、再挪', async () => {
  const pk = join(W, 'pk');
  const hook = join(pk, '.husky', 'pre-commit');
  mkdirSync(pk);
  const [launched, ended] = [deferred(), deferred()];
  const asked = vi.fn(async (_paths: readonly string[]) => false);
  let later: Promise<ExecResult> | undefined;
  act = async () => {
    put(hook);
    act = async () => {
      host.held.add(hook);
      launched.resolve();
      await ended.promise;
      host.held.delete(hook);
    };
    later = run(guarded(), { approveCreated: asked });
    await launched.promise;
  };
  const first = await run(guarded());
  ended.resolve();
  await later;
  expect(first.stderr).toContain(`${native(dirname(hook))} 没能恢复`);
  expect([asked.mock.calls, readdirSync(pk)]).toEqual([[[[native(dirname(hook))]]], ['.husky.blocked']]);
});

it('问的时候又换成了另一个的：不动它，写明是哪一处', async () => {
  const [husky, other] = [join(W, '.husky'), join(W, 'other')];
  act = () => void put(husky);
  const approveCreated = async () => {
    renameSync(put(other, 'new'), husky);
    return false;
  };
  expect((await run(guarded(), { approveCreated })).stderr).toContain(`${native(husky)} 没能恢复`);
  expect(readdirSync(W)).toEqual(['.husky']);
});
