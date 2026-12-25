// ============================================================
// scan.ts — 从盘上找出要盖住、要绑的路径，命令结束后再找一遍认出新出现的
//
// 沙箱里的命令是同一个用户，它改得动可写的根里的一切：目录改成读不得、名字改成不是 UTF-8 的、挪到几千级深的地方。找的时候漏掉的
// 一处，下一条命令改回来就读得到、改得了，所以找不进去的不能当作没有，整个盖住；找到一半变成进不去的，也不能当作读不了跳过。
// ============================================================

import { Buffer } from 'node:buffer';
// biome-ignore lint/style/noRestrictedImports: 只取类型与常数
import { type BigIntStats, constants } from 'node:fs';
// biome-ignore lint/style/noRestrictedImports: 沙箱要按路径在盘上的样子绑，这些路径不在存储根里
import { access, chmod, lstat, readdir, readFile, readlink, realpath, stat } from 'node:fs/promises';
import { basename, dirname, parse, resolve, sep } from 'node:path';
import { setTimeout as sleep } from 'node:timers/promises';
import { ancestorsOf, matchesRule, type SandboxPolicy } from '@aalis/api-reach';
import { TextError } from '@aalis/schema-i18n';
import { diskAnswers } from '@aalis/util-node-content-dirs';
import { entriesOf, entryName, inDir, nameOf, under, unopenable } from '@aalis/util-node-nofollow';
import {
  type Dir,
  folded,
  type Item,
  inside,
  native,
  same,
  slashed,
  type View,
  type Viewer,
  within,
} from './mounts.js';
import { inPool } from './pool.js';
import { standInOf } from './stand-in.js';
import { t } from './texts.js';

/**
 * 同时在读的目录至多这么多：经 libuv 的线程池（缺省 4 个线程），守护进程里别的文件读写也要用它。只比线程多一倍的话，主线程还在看上一批，
 * 线程就没有目录可读了：Windows 上一个 80 万项的主目录，8 个要 33 秒，32 个 24 秒
 */
const WIDTH = 32;

/**
 * 整条路径满 1024 字节、或满 100 段的目录太深，命令起之前不往里找，整个盖住。命令按相对路径一句循环就建得出几千级：往里找、判一条
 * 路径、bubblewrap 绑一条目录链的开销都比深度涨得快
 */
const tooDeep = (at: string | Buffer): boolean => Buffer.byteLength(at) >= 1024 || String(at).split(sep).length > 100;

/** 命令结束后找到整条路径这么多字节为止：Linux 上再长的按整条路径打不开 */
const PATH_MAX = 4096;

/** 判完这么多项让出一次：判一项最多零点几毫秒，一个目录可以有几十万项 */
const TURN = 256;

/**
 * 读不了就跳过的：读的期间没了、不是目录了、不是链接了（EINVAL），路径长过系统的上限，属主是别人、这个用户读不了的（沙箱里的命令是同一个用户，同样读不了，也改不了它的
 * 权限），远端断了的挂载。Windows 上断开的网络共享报的多半是 UNKNOWN：系统的错误码在 Node 里没有对应的都写成它。别的（描述符耗尽、磁盘
 * 出错）照抛：漏找的会露在沙箱里
 */
const UNREADABLE = new Set([
  'ENOENT',
  'ENOTDIR',
  'EINVAL',
  'EACCES',
  'EPERM',
  'ELOOP',
  'ENAMETOOLONG',
  'ENOTCONN',
  'ESTALE',
  'EHOSTDOWN',
  'EHOSTUNREACH',
  'ENETUNREACH',
  'ECONNRESET',
  'ECONNABORTED',
  'ECONNREFUSED',
  'UNKNOWN',
]);

const codeOf = (err: unknown): string => (err as NodeJS.ErrnoException).code ?? '';

const skipUnreadable = async (err: unknown): Promise<undefined> => {
  if (UNREADABLE.has(codeOf(err))) return undefined;
  // soft 挂载的网络盘、Windows 上的网络共享断了，报的与磁盘出错一样：看是不是挂载点、在不在网络位置
  const { path = '' } = err as NodeJS.ErrnoException;
  if (['EIO', 'ETIMEDOUT'].includes(codeOf(err)) && (slashed(path).startsWith('//') || (await mounts()).has(path)))
    return undefined;
  throw err;
};

/** 真实路径，照找与比用的写法 */
export const realOf = async (path: string): Promise<string> => slashed(await realpath(path));

/**
 * 链接指到哪。Windows 上 Node 建链接时去掉绝对的指向结尾的分隔符、把斜杠换成反斜杠，两种写法算一个：照记下的建回来的，读出来才还是它
 */
export const targetOf = (written: string): string =>
  process.platform === 'win32' ? slashed(written).replace(/(?<=[^:/])\/+$/, '') : written;

/** 此刻挂着的各处，与挂的是哪一个文件系统；只有 Linux 上看得到 */
async function mounts(): Promise<ReadonlyMap<string, string>> {
  const table = await readFile('/proc/self/mountinfo', 'utf8').catch(() => '');
  // 空白与反斜杠写成八进制
  const plain = (at: string) => at.replace(/\\(\d{3})/g, (_, code) => String.fromCharCode(Number.parseInt(code, 8)));
  return new Map(
    table.split('\n').flatMap(line => {
      const [, , device, , at] = line.split(' ');
      return at ? [[plain(at), device] as const] : [];
    }),
  );
}

/** 属主是这个用户的：沙箱里的命令改得了它的权限（root 不靠权限位，不算） */
const mine = ({ uid }: BigIntStats): boolean => {
  const own = process.getuid?.();
  return own !== 0 && uid === BigInt(own ?? -1);
};

/** 属主是这个用户、此刻却读不了或进不去的目录 */
const shut = (own: BigIntStats): boolean => mine(own) && (own.mode & 0o500n) !== 0o500n;

/** 别人的、只有属主自己进得去也读得了的目录 */
const foreign = (own: BigIntStats): boolean => process.getuid?.() !== 0 && !mine(own) && (own.mode & 0o055n) === 0n;

/**
 * 守护进程是 root 时，别的用户的、沙箱里的命令进不去的目录：它在沙箱里没有越过权限位的特权。里面的不用盖，也盖不上（bubblewrap 自己
 * 同样进不去，整条命令起不来）
 */
const barred = ({ uid, gid, mode }: BigIntStats): boolean =>
  process.getuid?.() === 0 &&
  uid !== 0n &&
  (mode & (process.getgroups!().includes(Number(gid)) ? 0o010n : 0o001n)) === 0n;

/** 装着 path 的各级目录里有 {@link barred} 的 */
async function beyond(path: string): Promise<boolean> {
  if (process.getuid?.() !== 0) return false;
  const uppers = await Promise.all(ancestorsOf(path).map(at => lstat(at, { bigint: true })));
  return uppers.some(barred);
}

/** 进得去目录 dir，不论列不列得出 */
const enterable = (dir: string | Buffer): Promise<boolean> =>
  access(dir, constants.X_OK).then(
    () => true,
    () => false,
  );

/** 挡着的一个目录 */
interface Blocker {
  readonly at: string | Buffer;
  readonly own: BigIntStats;
}

/** 挡着 at 的目录：它的上级里进不去的第一级。此刻没有一级挡着的没有 */
async function blockerOf(at: string | Buffer): Promise<Blocker | undefined> {
  const bytes = typeof at === 'string' ? Buffer.from(at) : at;
  for (let end = bytes.indexOf('/', 1); end > 0; end = bytes.indexOf('/', end + 1)) {
    const dir = nameOf(bytes.subarray(0, end));
    const own = await lstat(dir, { bigint: true }).catch(() => undefined);
    if (!own) return undefined;
    if (!(await enterable(dir))) return { at: dir, own };
  }
  return undefined;
}

/** 没有谁挡着、照样说没有权限的，查这么多次为止：别的命令可以正好在两步之间把权限改了回来 */
const TRIES = 10;

/**
 * 查 at 这一处，读不了的没有结果。报没有权限的不一定是读不了：在跑的命令可以反复改装着它的目录的权限。挡着的是这个用户自己的目录时交给
 * blocked，它放开了、交回 true 的再查；是别人的目录才算读不了。没有谁挡着却一直不许查的（别人挂的 FUSE、安全模块）也算
 */
async function reaching<T>(
  at: string | Buffer,
  look: () => Promise<T>,
  blocked: (dir: Blocker) => Promise<boolean>,
): Promise<T | undefined> {
  for (let tried = 0; tried < TRIES; ) {
    try {
      return await look();
    } catch (err) {
      if (codeOf(err) !== 'EACCES') return skipUnreadable(err);
    }
    const blocker = await blockerOf(at);
    if (!blocker) tried++;
    else if (!mine(blocker.own) || !(await blocked(blocker))) return undefined;
  }
  return undefined;
}

interface Entry {
  /** 比规则、写给人看用的写法：名字不是 UTF-8 的坏字节解成了替换字符，按它找不到这一项 */
  readonly path: string;
  /** 装着它的目录与它的名字，照原样 */
  readonly parent: string | Buffer;
  readonly name: string | Buffer;
  readonly dir: boolean;
  readonly link: boolean;
  readonly socket: boolean;
  readonly pipe: boolean;
  /** 太深、不往里找的目录 */
  readonly deep: boolean;
  /** 装着它的目录 */
  readonly holder: Dir;
}

/** 交不交得给 bubblewrap：参数是字符串，名字不是 UTF-8 的写不出 */
const mountable = ({ parent, name }: Pick<Entry, 'parent' | 'name'>): boolean =>
  typeof under(parent, name) === 'string';

/** 要保护却绑不上的：不执行 */
export const unmountable = (path: string) => new TextError(t('unmountable', { path }));

/** 要单独保护的太多，一次放不下：不执行，写明可写的目录里外各几处 */
export function tooMany(places: ReadonlyArray<Pick<Item, 'path'>>, { write }: Pick<SandboxPolicy, 'write'>): TextError {
  const inside = places.filter(({ path }) => within(write, path)).length;
  return new TextError(t('tooMany', { inside, outside: places.length - inside }));
}

export const idOf = ({ dev, ino }: Pick<BigIntStats, 'dev' | 'ino'>): string => `${dev}:${ino}`;

/** 装着它的目录是哪一个，加上它的名字。名字不是 UTF-8 的按字节写，前面多一条斜杠：不会与别的名字一样 */
export const keyOf = (holder: string, name: string | Buffer): string =>
  `${holder}/${typeof name === 'string' ? name : `/${name.toString('hex')}`}`;

/** 盖住它时换上的替身；目录换上的是空目录 */
const standing = (own: BigIntStats): Pick<Item, 'standIn'> => (own.isDirectory() ? {} : { standIn: standInOf(own) });

/** 找的途中路径在变：从头再来 */
export class Moving extends TextError {
  constructor() {
    super(t('moving'));
  }
}

/**
 * 逐项查类型时查不到的一项：没有权限的，整个目录算读不了（可能是一条命令刚改成进不去的）；别的照 {@link skipUnreadable}。系统打不开它
 * 本身的（{@link unopenable}）与目录的权限无关，只跳过它：命令同样打不开它
 */
const missed = async (err: unknown): Promise<undefined> => {
  if (codeOf(err) === 'EACCES' && !unopenable(err)) throw err;
  return skipUnreadable(err);
};

/** 一个目录是哪一个（给了 known 的照它，不再看），与里面的各项（{@link shut} 的，与别人的、列不出却进得去的没有）；不是目录的、不要看的是 false，没了的、读不了的没有结果 */
function open(
  at: string | Buffer,
  known: BigIntStats | undefined,
  wanted: (own: BigIntStats) => Promise<boolean>,
  blocked: (dir: Blocker) => Promise<boolean>,
) {
  const read = async (dir: string, own: BigIntStats) => {
    if (!own.isDirectory() || foreign(own) || barred(own) || !(await wanted(own))) return false;
    if (shut(own)) return { own };
    const entries = await entriesOf(dir, missed).catch(async err => {
      if (!['EACCES', 'EPERM'].includes(codeOf(err)) || mine(own) || !(await enterable(dir))) throw err;
    });
    return { own, entries };
  };
  // 名字写不成字符串的，按住了再进
  return reaching(
    at,
    () =>
      typeof at === 'string'
        ? (known ? Promise.resolve(known) : lstat(at, { bigint: true })).then(own => read(at, own))
        : inDir(at, async dir => read(dir, await stat(dir, { bigint: true }))),
    blocked,
  );
}

interface Visitor<Outer> {
  /** 看不看这个目录；不给的都看 */
  enter?(dir: Dir, outer: Outer): boolean;
  /** 看一项；交回 undefined 的目录不往里走，交回别的随它的各项交给下一层 */
  entry(entry: Entry, outer: Outer): Outer | undefined;
  /** 遇到列不出、按名字却可能打得开的目录（{@link shut} 的，别人的、进得去的），own 是它自己的；交回 true 的再读一遍 */
  shut(
    dir: Pick<Entry, 'path' | 'parent' | 'name'> & { readonly holder?: Dir; readonly own: BigIntStats },
  ): Promise<boolean>;
  /** 走到一半，这个 {@link mine} 的目录变得进不去；交回 true 的再查它下面的那一处，交回 false 的跳过那一处 */
  blocked(dir: Blocker): Promise<boolean>;
  /** 所在的盘不回话，不进去看；没有 holder 的是起点 */
  silent(dir: Pick<Pending<Outer>, 'path' | 'holder'>): void;
}

/** 要看的一个目录 */
interface Pending<Outer> extends Pick<Entry, 'path' | 'parent' | 'name'> {
  readonly outer: Outer;
  /** 装着它的目录与它所在的文件系统 */
  readonly holder?: Dir;
  readonly dev?: bigint;
  /** 不逐个看的，照起点的当 */
  readonly known?: BigIntStats;
}

/** 列过的一个目录，与列之前的改动时刻：换成了另一个的，那一个改名过来，时刻也不同。走到时没了的没有 */
interface Listed<Outer> {
  readonly dir: Pending<Outer>;
  readonly changed?: bigint;
}

/** 文件系统记的时刻，一格至多 10 毫秒（老内核上是一次时钟中断）；定时器可以早到 1 毫秒 */
const TICK_MS = 12;

/** 找完再看，变了的重新列、再看，至多这么多遍：构建、同步的程序可以不停地改 */
const RECHECKS = 3;

/**
 * 从 roots 往下逐项看，{@link tooDeep} 的不进去，给了 far 的到 {@link PATH_MAX} 为止。不进符号链接；samefs 时不进别的文件系统，挂着它的那一处连看都不看：断开的 NFS 缺省不报错，查一下就不返回；signal
 * 中止时抛出，出错的不再往下看。列过的目录记进 listed；seen 里的不再看
 */
async function walk<Outer extends {}>(
  roots: ReadonlyArray<Pick<Pending<Outer>, 'path' | 'outer'>>,
  {
    samefs = false,
    far = false,
    listed,
    seen,
    signal,
  }: {
    readonly samefs?: boolean;
    readonly far?: boolean;
    readonly listed?: Array<Listed<Outer>>;
    readonly seen?: ReadonlySet<string>;
    readonly signal?: AbortSignal;
  },
  visitor: Visitor<Outer>,
): Promise<void> {
  // Windows 上权限不在目录的属性里，不逐个看：要多花近一倍时间。挂在文件夹上的别的卷因此也会进去找，只是多找一些
  const once = samefs && process.platform === 'win32';
  const pending: Array<Pending<Outer>> = roots.map(root => ({
    parent: dirname(root.path),
    name: entryName(root.path),
    ...root,
  }));
  const mounted = await mounts();
  const elsewhere = (path: string) =>
    samefs &&
    mounted.has(path) &&
    mounted.get(path) !== mounted.get([...ancestorsOf(path), '/'].find(at => mounted.has(at)) ?? '');
  let judged = 0;
  const read = async (dir: Pending<Outer>): Promise<void> => {
    signal?.throwIfAborted();
    // 断开的 NFS 缺省不报错，查一下就不返回：先问。起点可以在挂载点下面
    if ((!dir.holder || mounted.has(dir.path)) && (await answering([dir.path], () => {})).length === 0)
      return visitor.silent(dir);
    const at = under(dir.parent, dir.name);
    const here = (own: BigIntStats): Dir => ({
      path: dir.path,
      id: idOf(own),
      born: own.birthtimeNs,
      up: dir.holder,
    });
    let changed: bigint | undefined;
    const opened = await open(
      at,
      dir.known,
      async own => {
        changed = own.ctimeNs;
        if (samefs && dir.dev !== undefined && own.dev !== dir.dev) return false;
        if (seen?.has(dir.path) || visitor.enter?.(here(own), dir.outer) === false) return false;
        // 刚改过的，紧接着再改一次记的是同一个时刻，看不出变了：走过一格再列
        if (listed && Math.abs(Date.now() - Number(own.ctimeMs)) < TICK_MS) await sleep(TICK_MS);
        return true;
      },
      visitor.blocked,
    );
    if (opened === false) return;
    // 没了的也记：别的程序可以改了名随即改回来
    if (!opened || opened.entries) listed?.push({ dir, changed });
    if (!opened) return;
    const { own, entries } = opened;
    if (!entries) {
      if (await visitor.shut({ ...dir, own })) pending.push(dir);
      return;
    }
    const holder = here(own);
    for (const entry of entries) {
      if (++judged % TURN === 0) await new Promise(setImmediate);
      const { name } = entry;
      const path = inside(dir.path, String(name));
      const isDir = entry.isDirectory();
      const whole = under(at, name);
      const deep = isDir && (far ? Buffer.byteLength(whole) >= PATH_MAX : tooDeep(whole));
      const next = visitor.entry(
        {
          path,
          parent: at,
          name,
          dir: isDir,
          link: entry.isSymbolicLink(),
          socket: entry.isSocket(),
          pipe: entry.isFIFO(),
          deep,
          holder,
        },
        dir.outer,
      );
      if (isDir && !deep && next !== undefined && !elsewhere(path))
        pending.push({ path, parent: at, name, outer: next, holder, dev: own.dev, ...(once && { known: own }) });
    }
  };
  await new Promise<void>((resolve, reject) => {
    let running = 0;
    let failed = false;
    const fail = (err: unknown): void => {
      failed = true;
      reject(err);
    };
    const advance = (): void => {
      while (!failed && running < WIDTH && pending.length > 0) {
        running++;
        read(pending.pop()!).then(() => {
          running--;
          advance();
        }, fail);
      }
      if (running === 0) resolve();
    };
    advance();
  });
}

/** 可写的地方里，样子与上级不同或自己不能被换掉的一项 */
export interface Guarded extends Item, Pick<Entry, 'parent' | 'name'> {
  /** {@link keyOf}：认「原来就有」用。沙箱外的程序以改名的方式换掉这个文件，还是同一个。进不去的目录是它自己的编号 */
  readonly key: string;
  /** 普通文件，而且只有这一个名字 */
  readonly plain: boolean;
  /** 装着它的目录，经它找得到上面各级；从哪里开始找的那个目录自己没有 */
  readonly above?: Dir;
}

/** 盖住的样子，自己也不能被换掉 */
const COVERED = { view: 'hidden', fixed: true } as const;

/** 命令结束后找一遍，加回过权限又进不去了的至多再加这么多次：别的命令可以不停地改 */
const REOPENS = 1000;

/** 命令结束后再找一遍要的 */
interface After {
  /** 原来就有的各项，按 key；没给的，里面的都算 */
  readonly known?: ReadonlyMap<string, Pick<Guarded, 'dir' | 'link'>>;
  /** 命令起来之后，一个目录里面是什么样子 */
  viewIn(dir: Dir): View;
  /** 新出现的照它看 */
  readonly look: Viewer;
  /** 管着 path 的规则里有不管 from 的 */
  apart(path: string, from: string): boolean;
  /** 加回了权限又进不去、超过 {@link REOPENS} 次之后遇到的目录记在这里，里面没查完 */
  readonly stuck: Set<string>;
  /** 起之前还没有、单独放写的几处：装着它的目录里只看它 */
  readonly absent: readonly string[];
}

/**
 * 从 roots（可写的，起之前连同会话的目录 dirs）往下找出每个 {@link Guarded}；新出现的都往里走，别的盖住的不往里走，只读的在 write
 * （策略里放写的各根）与 dirs 里才往里走：为建还没有的路径打开的目录里，原有的各项不归这里管（见 {@link namedIn}）。找的途中别的程序挪动过的，在两头都可能看不到：
 * 找完再看一遍列过的目录，变了的重新列。unseen 里的各处不进去看，所在的盘不回话的也记进去：没看成不等于没有。
 * - 命令起之前（不给 after）：{@link shut} 的与太深的目录整个盖住，unixSockets 以外的 socket、write 以外的命名管道（只读地绑挡不住往里写）
 *   盖住；要保护却绑不上的抛错；找到一半有目录变得进不去的、哪个 root 所在的盘不回话的抛 {@link Moving}；
 * - 命令结束后（给了 after）：只看原来就有的，与命令写得到的地方新出现的，后者照 after.look 看；新出现的只读或盖住的目录里，只看另有规则
 *   管的各项；原来就有、命令写得进的（起来之后才移到这里的），里面逐项看。对命令盖住的目录不看：它进不去，里面的不是它建的，此刻改回了权限的
 *   也一样。别的读不了、进不去的是命令改的，加回读与进再往里看（Windows 上不加，不往里看）。{@link tooDeep} 的照样往里找，到
 *   {@link PATH_MAX} 为止
 */
export async function guardedIn(
  roots: readonly string[],
  { write, dirs, unixSockets }: Pick<SandboxPolicy, 'write' | 'dirs' | 'unixSockets'>,
  look: Viewer,
  {
    after,
    unseen = new Set(),
    signal,
  }: { readonly after?: After; readonly unseen?: Set<string>; readonly signal?: AbortSignal } = {},
): Promise<Guarded[]> {
  const found: Array<Omit<Guarded, 'id' | 'holder' | 'born' | 'plain'> & { readonly isLink: boolean }> = [];
  const reopened = new Set<string>();
  let again = 0;
  /** 命令改成读不了、进不去的，加回属主的读与进。可写的根以外的不归这里改 */
  const reopen = async ({ at, own }: Blocker): Promise<boolean> => {
    if (!within(roots, String(at)))
      throw Object.assign(new Error(`EACCES: permission denied, open '${at}'`), { code: 'EACCES' });
    if (reopened.has(String(at)) && ++again > REOPENS) {
      after?.stuck.add(String(at));
      return false;
    }
    reopened.add(String(at));
    const mode = Number(own.mode & 0o7777n) | 0o500;
    return (await reaching(at, () => inDir(at, dir => chmod(dir, mode)).then(() => true), reopen)) ?? false;
  };
  const blocked = after
    ? reopen
    : async () => {
        throw new Moving();
      };
  const ours = after ? write : [...write, ...dirs];
  /** 照规则里面不归这里管的目录：盖住的，与 ours 以外只读的 */
  const closed = (path: string, view: View) => view === 'hidden' || (view === 'read' && !within(ours, path));
  // isNew：不是原来就有的，起之前样子与上级相同、没记过的也算；fresh：在新出现的、只读或盖住的目录里
  interface Outer {
    readonly view: View;
    readonly isNew: boolean;
    readonly fresh: boolean;
    readonly only?: string;
  }
  let listed: Array<Listed<Outer>> = [];
  const search = (from: ReadonlyArray<Pick<Pending<Outer>, 'path' | 'outer'>>, seen?: ReadonlySet<string>) =>
    walk(
      from,
      { far: after !== undefined, listed, seen, signal },
      {
        blocked,
        silent({ path, holder }) {
          if (!after && !holder) throw new Moving();
          unseen.add(path);
        },
        enter(dir, outer) {
          if (unseen.has(dir.path)) return false;
          const view = after && outer.only === undefined ? after.viewIn(dir) : 'write';
          return view === 'write' || (view === 'read' && !closed(dir.path, outer.view));
        },
        entry({ path, dir, link: isLink, name, parent, holder, socket, pipe, deep }, outer) {
          if (outer.only !== undefined && !same(outer.only, path)) return undefined;
          const key = keyOf(holder.id, name);
          const barred = !after && (deep || (socket && !within(unixSockets, path)) || (pipe && !within(write, path)));
          const was = after?.known?.get(key);
          /** 命令在这里建得了东西 */
          const writable = outer.only !== undefined || after?.viewIn(holder) === 'write';
          // 原来的链接、目录换成了别的：照新的看
          const old = !after?.known || (was !== undefined && (was.link === undefined ? !was.dir || dir : isLink));
          const isNew = !old && writable;
          const own = barred ? COVERED : (isNew ? after.look : look)(path, dir);
          const around = writable && !outer.isNew ? 'write' : outer.view;
          const differs = own.view !== around || (own.fixed && around === 'write');
          if ((old || isNew) && (differs || (outer.fresh && after?.apart(path, holder.path)))) {
            if (!after && !mountable({ parent, name })) throw unmountable(path);
            found.push({ path, dir, parent, name, key, above: holder, isLink, ...own });
          }
          if (closed(path, own.view) && (!after || (old && !within(write, path)))) return undefined;
          return { view: own.view, isNew, fresh: own.view !== 'write' && (outer.fresh || (differs && isNew)) };
        },
        async shut({ path, parent, name, holder, own }) {
          // 别人的加不回权限，也不是命令建的
          if (after) return mine(own) && reopen({ at: under(parent, name), own });
          if (!mountable({ parent, name })) throw unmountable(path);
          found.push({ path, dir: true, parent, name, key: idOf(own), above: holder, isLink: false, ...COVERED });
          return false;
        },
      },
    );
  /** 这一遍找到了、再看时不在了的各项原来在哪个目录里 */
  let lost = new Set<string | undefined>();
  /** 这一遍找到的各项，此刻不在的不算 */
  const settled = async (): Promise<Guarded[]> => {
    const seen = found.splice(0);
    const items = await inPool(seen, WIDTH, ({ isLink, ...item }) => {
      const look = async (at: string) => {
        const path = under(at, item.name);
        const own = await lstat(path, { bigint: true });
        // 列到它之后换成了另一种
        if (!after && (own.isDirectory() !== item.dir || own.isSymbolicLink() !== isLink)) throw new Moving();
        const holder = item.above?.id ?? idOf(await stat(at, { bigint: true }));
        const plain = own.isFile() && own.nlink === 1n;
        const which = { id: idOf(own), holder, born: own.birthtimeNs };
        return { ...item, ...which, plain, ...(isLink ? { link: targetOf(await readlink(path)) } : standing(own)) };
      };
      return reaching(under(item.parent, item.name), () => inDir(item.parent, look), blocked);
    });
    lost = new Set(seen.flatMap(({ above }, i) => (items[i] ? [] : [above?.path])));
    return items.filter(item => item !== undefined);
  };
  await search([
    ...roots.map(path => ({ path, outer: { view: look(path, true).view, isNew: false, fresh: false } })),
    ...(after?.absent ?? []).map(only => {
      return { path: dirname(only), outer: { view: 'write', isNew: false, fresh: false, only } as const };
    }),
  ]);
  let items = await settled();
  for (let left = RECHECKS; left > 0; left--) {
    const now = await inPool(listed, WIDTH, ({ dir: { parent, name } }) =>
      lstat(under(parent, name), { bigint: true }).catch(skipUnreadable),
    );
    const stale = new Set<string | undefined>(
      listed.flatMap(({ dir: { path }, changed }, i) => (now[i]?.ctimeNs === changed && !lost.has(path) ? [] : [path])),
    );
    if (stale.size === 0) break;
    // 装着它的也要重新列的，从那里走下来就到
    const from = listed.flatMap(({ dir }) => (stale.has(dir.path) && !stale.has(dir.holder?.path) ? [dir] : []));
    listed = listed.filter(({ dir }) => !stale.has(dir.path));
    items = items.filter(({ above }) => !stale.has(above?.path));
    await search(from, new Set(listed.map(({ dir }) => dir.path)));
    items.push(...(await settled()));
  }
  return items;
}

/**
 * 从开始找的根到 items 之间的各级目录，自己都不能被换掉：挪走一级，里面受保护的就跟着到了别的命令找不着、盖不到的地方。上面某一级已经
 * 是只读的，绑的时候不另绑
 */
export function holdersOf(items: readonly Guarded[], look: Viewer): Item[] {
  const holders = new Map<string, Item>();
  for (const { above } of items)
    for (let at = above; at?.up; at = at.up) {
      // 记过的上面还可以有没记的：可写的根互相套着时，从里面那个找起的只记到它为止
      if (holders.has(at.path)) continue;
      holders.set(at.path, {
        path: at.path,
        dir: true,
        id: at.id,
        holder: at.up.id,
        born: at.born,
        view: look(at.path, true).view,
        fixed: true,
      });
    }
  return [...holders.values()];
}

/** 按名字找到的一处；cover 是规则没中、照样要盖住的，其中 socket 与命名管道是 brief：别的程序随时开关；mountable 为假的绑不上去 */
export interface Named {
  readonly path: string;
  readonly cover: boolean;
  readonly brief?: boolean;
  readonly mountable: boolean;
}

/**
 * 从 area 往下（只在同一个文件系统里），要盖住的各处：hit 中了的，中了的目录不往里走；没中的里 socket 与命名管道（只读地绑
 * 挡不住往里写），太深的目录，与 {@link shut} 的目录（列不出、按名字照样打得开），走到一半变得进不去的也算。走到 skipped 里的不进去
 */
export async function namedIn(
  area: string,
  hit: (path: string) => boolean,
  { signal, skipped = [] }: { readonly signal?: AbortSignal; readonly skipped?: readonly string[] } = {},
): Promise<Named[]> {
  const found: Named[] = [];
  const inner = new Set(skipped.map(folded));
  await walk(
    [{ path: area, outer: true }],
    { samefs: true, signal },
    {
      entry(entry) {
        const { path, socket, pipe, deep } = entry;
        const named = hit(path);
        const brief = !named && (socket || pipe);
        if (named || deep || brief) found.push({ path, cover: !named, brief, mountable: mountable(entry) });
        return named || inner.has(folded(path)) ? undefined : true;
      },
      async shut(dir) {
        found.push({ path: dir.path, cover: true, mountable: mountable(dir) });
        return false;
      },
      async blocked({ at }) {
        found.push({ path: String(at), cover: true, mountable: typeof at === 'string' });
        return false;
      },
      silent() {
        throw new Moving();
      },
    },
  );
  return found;
}

/**
 * 写成具体位置的路径里已经在的，换成真实的路径（经过链接的绑不上去；大小写照盘上的），带上那里在沙箱里的样子。被这个用户自己的、此刻
 * 进不去的目录挡着的，换成整个盖住那个目录
 */
export async function existing(paths: Iterable<string>, look: Viewer): Promise<Item[]> {
  const items = await Promise.all(
    [...new Set(paths)].map(async path => {
      const covers: Item[] = [];
      const upper = dirname(path);
      const item = await reaching(
        path,
        async (): Promise<Item | undefined> => {
          const own = await lstat(path, { bigint: true });
          const link = own.isSymbolicLink();
          const at = link ? inside(await realOf(upper), basename(path)) : await realOf(path);
          if (await beyond(at)) return undefined;
          const holder = idOf(await stat(upper, { bigint: true }));
          const dir = own.isDirectory();
          const what = link ? { link: targetOf(await readlink(path)) } : standing(own);
          return { path: at, dir, id: idOf(own), holder, born: own.birthtimeNs, ...what, ...look(at, dir) };
        },
        async ({ at }) => {
          covers.push(...(await existing([String(at)], () => COVERED)));
          return false;
        },
      );
      return item ? [item] : covers;
    }),
  );
  return items.flat();
}

/**
 * 写成具体位置的 paths 里此刻查得了的。在的盘不回话的（断开的网络盘）、断了报错的不算，原因交给 silent：沙箱里同样读不到，不让每条命令都为它
 * 起不来
 */
export async function answering(paths: readonly string[], silent: (reason: unknown) => void): Promise<string[]> {
  const found = await Promise.all(
    paths.map(async path => {
      try {
        await diskAnswers(native(path));
        await lstat(path);
      } catch (err) {
        // 系统报的都带代码，没有代码的是没回话
        const code = codeOf(err);
        if (code && !['EIO', 'ETIMEDOUT'].includes(code)) return [path];
        silent(err);
        return [];
      }
      return [path];
    }),
  );
  return found.flat();
}

/** 盖住的目录里合计至多这么多项的，各项逐个盖住：一项一个挂载，名叫 .env 的 Python 虚拟环境这类有几千项 */
const FEW = 100;

/** 目录 dir 里各级的每一项；多过 {@link FEW} 项的、里面有绑不上去的名字的，一项都没有 */
async function itemsIn(dir: string): Promise<string[]> {
  const found: string[] = [];
  const dirs = [dir];
  for (const at of dirs) {
    for (const entry of (await entriesOf(at, missed).catch(skipUnreadable)) ?? []) {
      if (typeof entry.name !== 'string' || found.length === FEW) return [];
      const path = inside(at, entry.name);
      found.push(path);
      if (entry.isDirectory()) dirs.push(path);
    }
  }
  return found;
}

/**
 * items 里在 roots 下的盖住的目录，里面的各项也逐个盖住：不多的各级都盖；里面又放行了几处的（批过读的 .envs/.local/.django），走到它们经过的
 * 各级里都盖。不盖，git 就认不出它们没变：整个目录进不去的，收起、还原改动做不成；进得去的当它们被删掉了
 */
export async function besides(items: readonly Item[], roots: readonly string[], look: Viewer): Promise<Item[]> {
  const covers = (path: string) => within(roots, path) && look(path, true).view === 'hidden';
  const levels = new Set<string>();
  for (const { path, view } of items)
    if (view !== 'hidden') for (let at = dirname(path); covers(at); at = dirname(at)) levels.add(at);
  const covered = items.filter(({ path, dir }) => dir && covers(path));
  const names = await Promise.all([
    ...[...levels].map(async at => ((await readdir(at).catch(skipUnreadable)) ?? []).map(name => inside(at, name))),
    ...covered.map(({ path }) => itemsIn(path)),
  ]);
  return (await existing(names.flat(), look)).map(item => ({ ...item, fixed: true }));
}

/**
 * 走到 path 经过的每个链接（按它的真实上级写），最后一项是走到的地方；链接太多的（多半绕成圈）停在半路。有一处在 movable（命令写得到的
 * 地方）里的交回空的：它把那里的链接换掉，下一条命令照着放开的就是别处
 */
export async function stepsOf(path: string, movable: readonly string[]): Promise<string[]> {
  const split = (full: string) => {
    const { root } = parse(full);
    return { root: slashed(root), names: slashed(full.slice(root.length)).split('/').filter(Boolean) };
  };
  const links: string[] = [];
  let { root: at, names: rest } = split(path);
  for (let name = rest.shift(); name !== undefined && links.length < 40; name = rest.shift()) {
    const next = inside(at, name);
    const target = await readlink(next).catch(() => undefined);
    if (target === undefined) {
      at = next;
      continue;
    }
    links.push(next);
    const to = split(resolve(at, target));
    rest = [...to.names, ...rest];
    at = to.root;
  }
  const steps = [...links, at];
  const moves = (at: string) => movable.some(path => matchesRule({ path }, at, process.platform));
  return steps.some(moves) ? [] : steps;
}

/**
 * 这台机器上此刻有人在听的 unix socket 的真实路径（抽象地址的归网络命名空间管；写成相对路径的表里看不出在哪）。表里连上来的每一条也写着
 * 它的路径，一处可以有几百条：各算一次，规则多了每判一项都慢
 */
export async function boundSockets(): Promise<string[]> {
  const table = await readFile('/proc/net/unix', 'utf8');
  const listed = new Set([...table.matchAll(/^(?:\S+ +){6}\d+ (\/.*)$/gm)].map(([, path]) => path));
  const live = await answering([...listed], () => {});
  const found = await Promise.all(live.map(path => realpath(path).catch(skipUnreadable)));
  return found.filter(path => path !== undefined);
}
