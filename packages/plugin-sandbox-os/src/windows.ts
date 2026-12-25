// ============================================================
// windows.ts — 在 Windows 上经微软的 MXC 组件跑沙箱里的命令
//
// 找好的各处（located.ts）写成一份请求交给组件：哪里盖住、哪里只读、哪里可写，联不联网。规则写的是路径，起之后才建的、改名到这个路径
// 上的同样管；只有上级改了名、里面的跟着到了别的路径上，规则就管不到了，所以命令跑着时把每个装着受保护的项的目录里的一处开着，
// Windows 不让改它各级上级的名字。组件的进程一没，沙箱里的进程一个不留，退出后不用另等。
// ============================================================

// biome-ignore lint/style/noRestrictedImports: 开着沙箱要保护的文件，它们不在存储根里
import { type FileHandle, open, realpath } from 'node:fs/promises';
import { createServer } from 'node:net';
// biome-ignore lint/style/noRestrictedImports: 试跑的命令要一个在的临时目录
import { tmpdir } from 'node:os';
import { dirname, win32 } from 'node:path';
import type { ExecResult, ProcessService, SpawnHandle, SpawnOptions } from '@aalis/api-process';
import { ancestorsOf } from '@aalis/api-reach';
import type { SandboxCommand } from '@aalis/api-sandbox';
import type { Logger } from '@aalis/core';
import { TextError } from '@aalis/schema-i18n';
import { entriesOf } from '@aalis/util-node-nofollow';
import { type Launch, type Layout, LocatedSandbox, missing, type Ready, type Surroundings } from './located.js';
import {
  type Dir,
  folded,
  holds,
  type Item,
  inside,
  native,
  order,
  slashed,
  type View,
  type Viewer,
  within,
} from './mounts.js';
import { inPool } from './pool.js';
import { type Guarded, idOf, realOf, tooMany } from './scan.js';
import { t } from './texts.js';

/** 一处在沙箱里的样子，下面的都随它，除非另有一处。list 的列得出、看得到有没有，读写都不行 */
interface Place extends Pick<Item, 'path'> {
  readonly view: View | 'list';
}

/** 一条命令的请求里各条命令不同的 */
interface Box {
  readonly command: Pick<SandboxCommand, 'cmd' | 'args' | 'verbatim' | 'cwd'>;
  readonly env: Readonly<Record<string, string | undefined>>;
  readonly places: readonly Place[];
  /** 联网时只连得上本机这个端口；不给时断网 */
  readonly proxyPort?: number;
}

/** 一般程序认的写法：空的与带空白、引号的加引号，里面的引号转义，引号前的反斜杠加倍 */
const quoted = (arg: string): string =>
  /^[^\s"]+$/.test(arg) ? arg : `"${arg.replace(/(\\*)"/g, '$1$1\\"').replace(/(\\*)$/, '$1$1')}"`;

/** 程序名总带引号：从环境变量里展开出来的（{@link enter}），没有引号的完整路径会连同后面的参数一起当成程序名 */
export const commandLineOf = ({ cmd, args, verbatim }: Pick<SandboxCommand, 'cmd' | 'args' | 'verbatim'>): string =>
  [`"${cmd}"`, ...(verbatim ? args : args.map(quoted))].join(' ');

/** 盘根。它的授权只到它自己、直接放在它下面的文件与命令自己新建的文件夹：放写的传不到原有的文件夹里，放读的组件没有承诺 */
const VOLUME = /^[A-Za-z]:\/$/;

/** 盘上的一处与它的样子 */
type Found = Pick<Item, 'path' | 'view' | 'dir' | 'link'>;

/** 里面有放开了的东西的各级目录，到盘根为止；在网络位置的不算 */
const passedBy = (items: ReadonlyArray<Pick<Item, 'path' | 'view'>>): ReadonlySet<string> =>
  new Set(
    items.flatMap(({ path, view }) => {
      const { root } = win32.parse(path);
      if (view === 'hidden' || path.startsWith('//')) return [];
      return [...ancestorsOf(path).filter(at => at.length > root.length), root];
    }),
  );

/**
 * 样子与最近的上级不同的各处，盘根下的都算；哪一处都没写到的，沙箱里读不了、写不了。盖住的目录有两种写成列得出：下面又放开了东西的，往上级逐级找文件的程序（Node 找 package.json，git 找 .git）查到没有才接着找，报没有权限就停下；在 roots
 * 里的，里面提交着的文件查不到，git add -A 当它们被删掉了
 */
export function placesOf(items: readonly Found[], roots: readonly string[]): Place[] {
  const passed = passedBy(items);
  const places: Place[] = [];
  const above: Place[] = [];
  for (const { path, ...own } of [...items].sort((a, b) => (order(a.path) < order(b.path) ? -1 : 1))) {
    while (above.length > 0 && !holds([above[above.length - 1].path], path)) above.pop();
    const up = above.at(-1);
    const listed = own.view === 'hidden' && (passed.has(path) || (own.dir && within(roots, path)));
    const view = listed ? 'list' : own.view;
    if (path === up?.path || (view === (up?.view ?? 'hidden') && !VOLUME.test(up?.path ?? ''))) continue;
    above.push({ path, view });
    places.push({ path, view });
  }
  return places;
}

/** cmd 展开之后一行至多这么多字符，再长什么都不跑、退出码还是 0 */
const LINE_MAX = 8191;

/**
 * 系统给隔离的进程另建一个目录、命令一结束就删，TEMP、TMP 与 LOCALAPPDATA 由系统改成它，请求里写的不算：进去之后再设一次。命令行经环境
 * 变量交进去，延迟展开（!…!）出来的内容不再当作语法
 */
const enter = (line: string) =>
  `cmd.exe /d /v:on /s /c "set "TEMP=!TMPDIR!"&set "TMP=!TMPDIR!"&set "LOCALAPPDATA=!SANDBOX_LOCALAPPDATA!"&${line}"`;

/** 不带长路径写法的，整条至多这么多个字符：请求里有一条更长的，组件整个起不来 */
const PATH_MAX = 259;

const written = (path: string): string => {
  const own = native(path);
  return own.length > PATH_MAX ? win32.toNamespacedPath(own) : own;
};

/** 组件收的请求（协议的 1.0.0 版） */
export function requestOf({ command, env, places, proxyPort }: Box): object {
  const line = commandLineOf(command);
  if (enter(line).length > LINE_MAX) throw new TextError(t('lineTooLong'));
  const local = Object.entries(env).find(([name]) => name.toUpperCase() === 'LOCALAPPDATA')?.[1];
  const paths = (view: Place['view']) => places.flatMap(each => (each.view === view ? [written(each.path)] : []));
  return {
    version: '1.0.0',
    containment: 'processcontainer',
    process: {
      commandLine: enter('!SANDBOX_COMMAND!'),
      cwd: command.cwd,
      env: Object.entries({ ...env, SANDBOX_COMMAND: line, SANDBOX_LOCALAPPDATA: local }).flatMap(([name, value]) =>
        value === undefined ? [] : [`${name}=${value}`],
      ),
    },
    filesystem: { readwritePaths: paths('write'), readonlyPaths: paths('read'), deniedPaths: paths('hidden') },
    processContainer: { filesystem: { enumeratePaths: paths('list') } },
    network: {
      egress: { default: 'deny' },
      ...(proxyPort !== undefined && { ingress: { default: 'allow', hostLoopback: 'allow' } }),
    },
    ...(proxyPort !== undefined && { runtimeConfig: { networkProxy: `http://127.0.0.1:${proxyPort}` } }),
    // 界面调用关掉的话，多数程序（Node、git、PowerShell）起不来；剪贴板与模拟按键缺省就关着
    ui: { disable: false },
  };
}

/** 命令跑着时开着的一处 */
type Pin = Pick<Guarded, 'path' | 'id'>;

/**
 * items 里要开着哪几处：每个装着受保护的项的目录里一处，开始找的根除外（放写的目录自己，组件不让命令挪走）。深的在前，开着了它各级上级就都挪不走
 * 了；同一个目录里先挑目录：开着的文件别的程序换不掉（写好新的再改名换上，编辑器与 git 常这样做），开着的目录里照样换得掉。命令写得到的
 * （里面没有受保护的文件的 .vscode）不挑：开着也删得掉、挪得走，按不住别的。链接自己开不了（开着的是它指到的地方）
 */
export function pinsOf(items: readonly Guarded[]): Pin[] {
  const depth = ({ path }: Guarded) => path.split('/').length;
  const pinned = new Set<string>();
  return items
    .filter(({ link, view }) => link === undefined && view !== 'write')
    .sort((a, b) => depth(b) - depth(a) || Number(b.dir) - Number(a.dir))
    .flatMap(({ path, id, above }) => {
      if (!above?.up || pinned.has(above.path)) return [];
      for (let at = above; at.up; at = at.up) pinned.add(at.path);
      return [{ path, id }];
    });
}

/**
 * paths 里打不开的。closed：这个用户没有权限，命令同样读不了、改不了，挪到哪里都一样，不用管；写进请求里，组件却可能整个起不来。away：同步盘
 * 里没取下来、同步程序又没开着，读过一次之后打开就报 UNKNOWN；组件认得它，照写。held：正被别的程序独占着，写进请求里组件也起不来
 */
async function unopenedAmong(paths: Iterable<string>): Promise<ReadonlyMap<string, 'closed' | 'away' | 'held'>> {
  const unopened = new Map<string, 'closed' | 'away' | 'held'>();
  await inPool([...new Set(paths)], WIDTH, async path => {
    try {
      await (await open(path)).close();
    } catch (err) {
      const { code } = err as NodeJS.ErrnoException;
      if (code === 'EPERM' || code === 'EACCES') unopened.set(path, 'closed');
      else if (code === 'EBUSY') unopened.set(path, 'held');
      else if (code === 'UNKNOWN') unopened.set(path, 'away');
      else if (code !== 'ENOENT') throw err;
    }
  });
  return unopened;
}

/** 开着 pins 各处，交回全部放开的函数；开的时候已经不是找到的那一个了的，都不开、交回 undefined */
export async function hold(pins: readonly Pin[]): Promise<(() => Promise<void>) | undefined> {
  const held: FileHandle[] = [];
  const release = async () => {
    await Promise.all(held.splice(0).map(file => file.close()));
  };
  let failed: unknown;
  // 有一处没开成，别的等它们落定了再放开
  await inPool(pins, WIDTH, async ({ path, id }) => {
    if (failed) return;
    try {
      const file = await open(path);
      held.push(file);
      if (idOf(await file.stat({ bigint: true })) !== id) throw Object.assign(new Error(), { code: 'ENOENT' });
    } catch (err) {
      failed ??= err;
    }
  });
  if (!failed) return release;
  await release();
  if ((failed as NodeJS.ErrnoException).code === 'ENOENT') return undefined;
  throw failed;
}

/** 本机各个盘的根。网络盘不在里面：断开的要等十几秒才问得出 */
async function volumes(proc: Pick<ProcessService, 'spawn'>, signal: AbortSignal): Promise<string[]> {
  const { stdout } = await proc.spawn(`${process.env.SystemRoot}\\System32\\mountvol.exe`, [], { signal }).wait();
  return [...stdout.matchAll(/^\s+([A-Z]:\\)\s*$/gm)].map(([, root]) => slashed(root));
}

/** 目录 root 与它里面的各个文件夹，带上各自的样子；这个用户列不出它的没有 */
async function foldersOf(root: string, look: Viewer): Promise<Found[]> {
  const entries = await entriesOf(root, async () => undefined).catch(() => undefined);
  if (!entries) return [];
  const folders = entries.flatMap(entry => (entry.isDirectory() ? [inside(root, String(entry.name))] : []));
  return [root, ...folders].map(path => ({ path, view: look(path, true).view, dir: true }));
}

/** 组件起不了命令的几种原因 */
const FAILURES = [
  'malformed_request',
  'unsupported_containment',
  'unsupported_phase',
  'backend_unavailable',
  'policy_validation',
  'backend_error',
];

/**
 * 组件自己没起得来时，把原因写成一行 JSON 放在错误输出的最后，前面可以另有几行；退出码是 -1，拒掉请求的是 1。命令自己也能以同样的样子
 * 结束：认它写的是哪一种
 */
export function whyFailed({ code, stdout, stderr }: ExecResult): string | undefined {
  if (code === 0 || stdout !== '') return undefined;
  try {
    const { error } = JSON.parse(stderr.trimEnd().split('\n').at(-1)!);
    return FAILURES.includes(error.code) ? error.message : undefined;
  } catch {
    return undefined;
  }
}

/** 组件读一份请求打开它两次：先看一眼，再读 */
const READS = 2;

/** 请求里有命令的环境变量，不落盘：经一次性的命名管道交给组件，读完就关。要起的那一拍 current 说不该起了的，不起、交回 undefined */
async function launch(
  proc: Pick<ProcessService, 'spawn'>,
  launcher: string,
  request: object,
  options: SpawnOptions & { readonly signal: AbortSignal },
  current: () => boolean = () => true,
): Promise<SpawnHandle | undefined> {
  const text = JSON.stringify(request);
  let reads = 0;
  const name = `\\\\.\\pipe\\${crypto.randomUUID()}`;
  const server = createServer(socket => {
    socket.on('error', () => {});
    socket.end(text);
    if (++reads === READS) server.close();
  });
  await new Promise<void>((resolve, reject) => {
    server.on('error', reject);
    server.listen(name, resolve);
  });
  let handle: SpawnHandle | undefined;
  try {
    options.signal.throwIfAborted();
    // 组件按工作目录找它要的库，不在命令写得进的目录里起
    if (current()) handle = proc.spawn(launcher, [name], { ...options, cwd: dirname(launcher) });
  } finally {
    if (!handle) server.close();
  }
  const result = handle?.wait().finally(() => server.close());
  return handle && Object.assign(Object.create(handle) as SpawnHandle, { wait: () => result });
}

/** 同时试着打开的至多这么多处 */
const WIDTH = 8;

/** 一份请求里至多这么多处：再多组件要十几秒才起得来 */
const MAX_PLACES = 4000;

export class Mxc extends LocatedSandbox {
  constructor(
    proc: Pick<ProcessService, 'spawn'>,
    logger: Pick<Logger, 'warn'>,
    activation: AbortSignal,
    /** 组件的启动程序 */
    private readonly launcher: string,
  ) {
    super(proc, logger, activation);
  }

  protected async surround({ toolchain }: Launch): Promise<Surroundings> {
    const tools = toolchain.map(slashed);
    const { SystemRoot, ProgramFiles, 'ProgramFiles(x86)': ProgramFiles32 } = process.env;
    const system = [SystemRoot, ProgramFiles, ProgramFiles32].flatMap(dir => (dir ? [slashed(dir)] : []));
    // PATH 里总有系统目录：几十万项，只有管理员写得进，不在里面找。AppData 是各程序自己的数据，同样几十万项，只找 PATH 指到的
    const areas = tools.filter(dir => !within(system, dir));
    return {
      readable: [...system, ...tools],
      areas,
      skipped: ['AppData'],
      never: [],
      hidden: [],
      listening: async () => [],
    };
  }

  protected async prepare(
    { command, env, signal, policy }: Launch,
    { look, absent, located, before }: Layout,
  ): Promise<Ready> {
    // 映射的网络盘符取真实路径才认得出；不在的由调用方查
    const cwd = await realOf(command.cwd).catch(() => slashed(command.cwd));
    // 请求经 cmd 进去（{@link enter}）：它进不了这种位置，改到系统目录里执行，退出码照给
    if (cwd.startsWith('//')) throw new TextError(t('remoteCwd', { path: command.cwd }));
    const disks = policy.readWithin ? [] : await volumes(this.proc, signal);
    const opened = absent.map((path): Found => ({ path, view: look(path, true).view, dir: true }));
    const items = [...located, ...before, ...opened];
    // 列得出的传到下面各级：经过的每一级里，别的文件夹照旧整个盖住，不让列。这个用户自己也列不出的一级，不写成列得出。默认可读时，会话的
    // 目录可以在没列进来的盘上，经过的各级同样要写。盘根的授权传不到里面的文件夹，放写的也要列
    const levels = [...passedBy(items)].filter(dir => VOLUME.test(dir) || look(dir, true).view !== 'write');
    const beside = await Promise.all([...new Set([...disks, ...levels])].map(dir => foldersOf(dir, look)));
    // 链接不写：规则按链接指到的地方算
    const around = [...items, ...beside.flat()].filter(({ link }) => link === undefined);
    const unopened = await unopenedAmong(around.map(({ path }) => path));
    // 打不开的先去掉：它下面打得开的，样子与它一样也要写
    const places = placesOf(
      around.filter(({ path }) => unopened.get(path) !== 'closed'),
      [...policy.write, ...policy.dirs],
    );
    if (places.length > MAX_PLACES) throw tooMany(places, policy);
    // 进不去的，cmd 自己的说明是系统的编码，读出来是乱码
    if ((places.findLast(({ path }) => holds([path], cwd))?.view ?? 'hidden') === 'hidden' && !(await missing(cwd)))
      throw new TextError(t('hiddenCwd', { path: command.cwd }));
    // 放开之后命令又读得到：不执行
    const held = places.find(({ path }) => unopened.get(path) === 'held');
    if (held) throw new TextError(t('held', { path: native(held.path) }));
    // 写不得的会话目录里，命令挪不动
    const pins = pinsOf(before.filter(({ path }) => within(policy.write, path) && !unopened.has(path)));
    const proxyPort = policy.network === 'off' ? undefined : policy.network.proxyPort;
    const request = requestOf({ command, env, places, proxyPort });
    // 规则写的是路径：一个目录照它此刻的路径算，别的程序挪到了哪里就照哪里的
    const views = new Map(places.map(({ path, view }) => [folded(path), view === 'list' ? 'hidden' : view]));
    const viewIn = ({ path }: Dir): View => {
      for (let at = folded(path); ; at = dirname(at)) {
        const view = views.get(at);
        if (view || dirname(at) === at) return view ?? 'hidden';
      }
    };
    const start = async (current: () => boolean) => {
      // 又有了的，里面可以已经有要保护的
      if ((await Promise.all(absent.map(missing))).includes(false)) return undefined;
      const release = await hold(pins);
      if (!release) return undefined;
      let handle: SpawnHandle | undefined;
      try {
        handle = await launch(this.proc, this.launcher, request, { cwd: command.cwd, env, signal }, current);
      } finally {
        if (!handle) await release();
      }
      const result = handle
        ?.wait()
        .then(ended => {
          const reason = whyFailed(ended);
          if (reason) return { ...ended, stderr: `[沙箱没起来，命令没有执行：${reason}]` };
          // cmd 的这句话是系统的编码，读出来是乱码
          if (ended.stderr.startsWith(`'"${command.cmd}"'`))
            return { ...ended, stderr: `[找不到程序 ${command.cmd}：没有安装，或不在命令的 PATH 里]` };
          return ended;
        })
        .finally(release);
      return handle && Object.assign(Object.create(handle) as SpawnHandle, { wait: () => result });
    };
    return { start, viewIn };
  }
}

/** 试跑一条命令，盖住 hidden；做成了的再起一次 Node：没有桌面会话时（以服务方式、经远程终端启动）只有 cmd 起得来 */
export async function trial(
  proc: Pick<ProcessService, 'spawn'>,
  launcher: string,
  hidden: string,
  command: string,
  options: SpawnOptions & { readonly signal: AbortSignal },
): Promise<SpawnHandle | undefined> {
  const node = await realpath(process.execPath);
  const root = process.env.SystemRoot!;
  const env = { ...process.env, TMPDIR: tmpdir() };
  const places: Place[] = [
    { path: slashed(root), view: 'read' },
    { path: slashed(dirname(node)), view: 'read' },
    { path: slashed(hidden), view: 'hidden' },
    // 更新早于 2026 年 9 月 22 日的系统不认它，组件整个起不来
    { path: slashed(tmpdir()), view: 'list' },
  ];
  const args = ['/d', '/c', `${command} || "${node}" -v >nul`];
  const box = { command: { cmd: 'cmd.exe', args, verbatim: true, cwd: root }, env, places };
  return launch(proc, launcher, requestOf(box), options);
}
