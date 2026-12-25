// ============================================================
// located.ts — 按位置拦的沙箱（Linux、Windows）公用的一半
//
// 这两个系统的隔离只认具体的位置。每条命令起之前：按策略在盘上找出要盖住、要拦写的位置（scan.ts），交给各系统起。命令结束后：停掉它
// 留在后台的，再找一遍，新出现的受保护项交给起命令的一方问留不留，不留的改名挪开。启动时还没有的盖不住，只能这样事后查；命令跑着的
// 时候别的程序也可能新建这些名字，盘上看不出是谁建的，所以先问，不直接挪；别的命令与文件工具经批准写的认得出，不问。只因名字像密钥
// 而受保护的（.env 这类）新出现了留着：它们不会被谁自动执行，命令本来就改得了项目里的代码，留着不多给它什么；之后的命令照样读不到。
// 这只对普通文件、又没有别的名字的成立：链接与有几个名字的，之后写进去的经另一个名字读得到；目录里面可以装着会被自动执行的。
//
// 几条命令同时跑时，起一条要盖的东西不许被另一条藏起来：装着受保护的项的各级目录都不许挪动，一条命令挪得动的，只有它起来之后才
// 出现的，那些它结束时照样问。一处是谁建的归最早的那一条问：后起的看到过的当作原来就有，先起的结束时没批准的，再从后起的那里去掉。
// ============================================================

import { Buffer } from 'node:buffer';
// biome-ignore lint/style/noRestrictedImports: 命令结束后把没批的改名，这些路径不在存储根里；与文件工具写的分得出先后，要在一拍里做完
import { lstatSync, readlinkSync, renameSync, statSync, symlinkSync } from 'node:fs';
// biome-ignore lint/style/noRestrictedImports: 沙箱按路径在盘上的样子拦，这些路径不在存储根里
import { chmod, lstat, stat } from 'node:fs/promises';
// biome-ignore lint/style/noRestrictedImports: 用户主目录是找受保护名字的一处
import { homedir } from 'node:os';
import { basename, dirname, isAbsolute } from 'node:path';
import type { ExecResult, ProcessService, SpawnHandle } from '@aalis/api-process';
import { ancestorsOf, type PathRule, type SandboxPolicy, sourceOf, stagedIn } from '@aalis/api-reach';
import type { SandboxCommand } from '@aalis/api-sandbox';
import type { Logger } from '@aalis/core';
import { TextError, textOf, toSource } from '@aalis/schema-i18n';
import { diskAnswers } from '@aalis/util-node-content-dirs';
import { inDir, nameOf, under } from '@aalis/util-node-nofollow';
import {
  apartBy,
  type Dir,
  folded,
  type Item,
  inside,
  matching,
  native,
  order,
  policyOf,
  SHM,
  same,
  slashed,
  type View,
  type Viewer,
  viewer,
  whichOf,
  within,
} from './mounts.js';
import {
  answering,
  existing,
  type Guarded,
  guardedIn,
  idOf,
  keyOf,
  Moving,
  type Named,
  namedIn,
  realOf,
  targetOf,
  unmountable,
} from './scan.js';
import { t } from './texts.js';

/** 可写的根以外按名字读不得的各项，找过一遍管这么久 */
const NAMED_FOR_MS = 10 * 60_000;

/** 找好之后盘上的路径换了（起的时候对不上，或启动程序自己报错退出），或策略改了：从头再来，至多试这么多次 */
const TRIES = 5;

/** 新出现的可能是还在跑的别的命令建的，等这么久看它是不是用完就删 */
const BRIEF_MS = 2000;

/** 错误输出里至多逐处写这么多处 */
const TOLD = 20;

/** 管着 path 的规则里，有不管 from 的（{@link apartBy}） */
type Apart = (path: string, from: string) => boolean;

/** 一处批过写（或本来就写得）；目录看的是里面能不能新建一项。apart 照问的那条命令的规则 */
type Grant = (path: string, dir: boolean, apart: Apart) => boolean;

/** 批的是这几个路径与它们下面的（另有规则管的不算，与事先申请写它们一样），连同建它们要建的上级 */
const grantOf =
  (paths: readonly string[]): Grant =>
  (path, dir, apart) =>
    paths.some(each => (within([each], path) && !apart(path, each)) || (dir && within([path], each)));

/** 按路径批过写的，一处一条，键是路径：装着它的目录移了地方，跟着移（{@link LocatedSandbox.#relocate}） */
const approvals = ({ approvedWrite }: SandboxPolicy) => approvedWrite.map(path => [path, grantOf([path])] as const);

/** 放开的样子：命令结束后，新出现的里批过写的照它看 */
const OPEN = { view: 'write', fixed: false } as const;

/** 在起的、在跑的与还没查完的一条命令。scanned、launched 是同一个序号：这条命令最后一次看完盘、起了 */
interface Run {
  scanned: number;
  launched: number;
  /** 起了之后才有：找好的各处，与它自己写得的，按路径批过的除外（key 相同的写得的相同） */
  own?: Layout & Pick<Ready, 'viewIn'> & { readonly key: string; readonly grant: Grant; readonly apart: Apart };
  /** 它起来之后可能出现、不算它没批就建的：此刻别的命令写得的，之后别处新批的，它自己写得的；按路径批的，键是路径 */
  readonly grants: Map<string, Grant>;
  /** 它跑着的时候，别的命令结束时在它写得到的地方挪开、建回来的 */
  readonly undone: string[];
  /** 找路径的期间，文件工具或别的命令挪过东西：找好的不作数 */
  shifted: boolean;
  /** 开始找之前的时刻，与 birthtimeNs 同一个单位；毫秒往上取：同一毫秒里先建好的也算在前 */
  readonly begun: bigint;
  /**
   * 头一次在可写的根与会话的目录里找到的各项（{@link placeOf}）。从头再来时，在这些地方的与 begun 之前就建好的才绑，之后新建的
   * 同命令起来之后出现的一样：别的命令不停地建删测试的夹具、别的程序不停地换掉临时文件（/tmp）时，每次都绑新的，总有一项在放行之前
   * 变了。头一次没找到不等于那时没有：目录进不去、正在挪地方时看不到里面。记不下建立时间的文件系统报 0，总算原来就有的
   */
  first?: Set<string>;
  /** 别处头一次看到的 socket 与命名管道：同 first，从头再来时只盖这些里还在的 */
  sockets?: Set<string>;
  /** 挪过来的都看过、不是它建的记进了 known */
  adopted: Promise<unknown>;
  /** 命令结束后才有：它跑着时出现的一处，可能是它建的，批没批过不看 */
  appeared?: (item: Guarded) => boolean;
}

/** 命令起来之后照它看：run 的规则，加上此刻批过写的 */
function since({ grants }: Run, { look, apart }: Pick<NonNullable<Run['own']>, 'look' | 'apart'>) {
  const granted = (path: string, dir: boolean) => [...grants.values()].some(grant => grant(path, dir, apart));
  const opened: Viewer = (path, dir) => (granted(path, dir) ? OPEN : look(path, dir));
  return { granted, opened };
}

/** 找到的一项在哪：哪一个目录里的哪个名字。删掉的目录的编号会给新建的用，连建立的时间一起认 */
const placeOf = ({ key, above }: Guarded): string => `${above?.born}/${key}`;

/** 要保护的，不是只为守着原样才绑的 */
const guardedBy = ({ writeDeny }: SandboxPolicy): ((item: Guarded) => boolean) => {
  const denied = matching(writeDeny);
  return ({ path, view }) => view === 'hidden' || denied(path);
};

/** 绑过、此刻没了的，与不用保护、换成了另一个的，从 first 里去掉，交回有没有去掉的 */
function dropChanged({ first }: Run, { before, policy }: Pick<Layout, 'before' | 'policy'>): boolean {
  const kept = guardedBy(policy);
  const changed = before.filter(each => gone(each.path) || (!kept(each) && replaced(each)));
  return changed.filter(each => first!.delete(placeOf(each))).length > 0;
}

/** 命令结束后查出来、没批准的一处；was 是原来在这里的链接，gone 的此刻不在原处 */
type Unapproved = Guarded & { readonly was?: Guarded; readonly gone?: boolean };

/** 起一条命令要的 */
export interface Launch {
  readonly command: SandboxCommand;
  /** 命令的完整环境 */
  readonly env: Readonly<Record<string, string | undefined>>;
  /** 凭据给的，不看命令另加的 */
  readonly PATH: string | undefined;
  /** 读限在根里时另放的工具链目录，只按凭据给的 PATH 推出 */
  readonly toolchain: readonly string[];
  /** 已合并了这次激活的 */
  readonly signal: AbortSignal;
  readonly policy: SandboxPolicy;
}

/** 策略之外，这个系统上还要拦的与要放的 */
export interface Surroundings {
  /** 读限在根里时，系统与工具链里另放的 */
  readonly readable: readonly string[];
  /** 用户主目录之外，按名字读不得的还要去哪里找 */
  readonly areas: readonly string[];
  /** 用户主目录下不进去找的几个目录 */
  readonly skipped?: readonly string[];
  /** 永远不准的，批过写也打不开 */
  readonly never: readonly PathRule[];
  /** 另要盖住的 */
  readonly hidden: readonly PathRule[];
  /** 此刻有人在听的 socket，一样要盖住：别处都找完之后才调 */
  listening(): Promise<readonly string[]>;
}

/** 找好的各处 */
export interface Layout {
  readonly look: Viewer;
  readonly policy: SandboxPolicy;
  /** 可写的根里已经在的，与 openings 里已经在的 */
  readonly roots: readonly string[];
  /** 为建批过写、还没有的路径放写的：还没有的各级上级，Linux 上连同最近的已有上级 */
  readonly openings: readonly string[];
  /** Windows 上批过写、还没有的路径里最上面还没有的那一级 */
  readonly absent: readonly string[];
  /** 写成具体位置的与在别处按名字找到的 */
  readonly located: readonly Item[];
  /** 可写的根与会话的目录里起之前就在的受保护项，按 key；起了之后另记不是这条命令建的 */
  readonly known: Map<string, Guarded>;
  /** 其中要绑的 */
  readonly before: readonly Guarded[];
  /** 可写的根里另挂着的盘没回话、没看成的：里面的分不出是不是原来就有 */
  readonly unseen: readonly string[];
}

/** 排好了，等着起 */
export interface Ready {
  /** 起它；盘上又变了、对不上的，与 current 说不该起了的，不起、交回 undefined；它抛出的重来一遍 */
  start(current: () => boolean): Promise<SpawnHandle | undefined>;
  /** 起来之后，一个目录里面实际是什么样子，照这个系统自己的规矩 */
  viewIn(dir: Dir): View;
}

export abstract class LocatedSandbox {
  /** 找过的地方 → 什么时候找的、找到了哪些；键含按哪些规则找 */
  readonly #found = new Map<string, { readonly at: number; readonly items: Promise<Named[]> }>();
  /** 在起的与还没收完尾的命令 */
  readonly #running = new Set<Promise<unknown>>();
  readonly #runs = new Set<Run>();
  #clock = 0;
  /** 文件工具准了写、还没写完的 */
  readonly #writing = new Set<readonly [path: string, grant: Grant]>();
  /** 没批的一批一批地恢复：几条命令前后脚结束时会各查出同一处 */
  #undoing: Promise<unknown> = Promise.resolve();

  constructor(
    protected readonly proc: Pick<ProcessService, 'spawn'>,
    private readonly logger: Pick<Logger, 'warn'>,
    /** 本插件这次激活的中止信号 */
    private readonly activation: AbortSignal,
  ) {}

  protected abstract surround(launch: Launch): Promise<Surroundings>;

  /** 按找好的各处排好怎么起 */
  protected abstract prepare(launch: Launch, layout: Layout): Promise<Ready>;

  /** 命令自己退出之后，等它留下的都停干净；退出时就都停了的系统上不用等 */
  protected async emptied(_handle: SpawnHandle): Promise<void> {}

  /** 记进还没收完尾的，落定时移出 */
  #track<T>(work: Promise<T>): Promise<T> {
    this.#running.add(work);
    const done = () => void this.#running.delete(work);
    work.then(done, done);
    return work;
  }

  /** 起一条命令 */
  spawn(given: Omit<Launch, 'policy'>): Promise<SpawnHandle> {
    return this.#track(this.#start(given));
  }

  /** 告诉在跑的各条命令：这些此后出现了，不算它们没批就建的 */
  #grant(key: string, grant: Grant): void {
    for (const { grants } of this.#runs) grants.set(key, grant);
  }

  /**
   * 各条命令记着的原来就有的与批过的，跟着盘上改：from 里面的挪到了 to 里面，from 自己不再算（to 由文件工具写到那里时另记）；没给 to
   * 的，from 与它里面已经不在的不再算。还在跑的命令批过写的，原处照旧算：它可以再建
   */
  #relocate(from: string, to?: string): void {
    const live = new Set([...this.#runs].flatMap(({ own }) => own?.policy.approvedWrite ?? []));
    /** 里面的一处此刻在哪；from 自己与没给 to 的没有 */
    const now = (path: string) => (to === undefined || same(path, from) ? undefined : to + path.slice(from.length));
    for (const run of this.#runs) {
      const { own, grants } = run;
      for (const path of [...grants.keys()].filter(path => within([from], path) && (to !== undefined || gone(path)))) {
        if (!live.has(path)) grants.delete(path);
        const at = now(path);
        if (at) grants.set(at, grantOf([at]));
      }
      if (!own) {
        run.shifted ||= to !== undefined;
        continue;
      }
      for (const [key, item] of own.known) {
        const { path, parent } = item;
        if (!within([from], path) || (to === undefined && !replaced(item))) continue;
        const at = now(path);
        if (!at) own.known.delete(key);
        else own.known.set(key, { ...item, path: at, parent: typeof parent === 'string' ? dirname(at) : parent });
      }
      if (to === undefined) continue;
      const root = own.roots.find(each => within([each], from));
      const up = root === undefined || same(root, from) ? undefined : levelsTo(dirname(from), root);
      // 在原处不受保护的，写它本来就不用批；到了这里才受保护，是这次挪动，挪动已经批过
      const open = (path: string) => isOpen(own.look(path, false));
      this.#adopt(run, from, to, up, ({ path, above }) => own.viewIn(above) !== 'write' || open(path));
    }
  }

  /**
   * from（装着它的目录是 up）挪到了 to：里面受保护的，was 照它在原处的样子说不是 run 的命令建的，记成原来就有的。没看成的照问
   */
  #adopt(
    run: Run,
    from: string,
    to: string,
    up: Dir | undefined,
    was: (item: { readonly path: string; readonly above: Dir }) => boolean,
  ): void {
    const { own } = run;
    if (!own || !within(own.roots, to)) return;
    const { opened } = since(run, own);
    const back = (path: string) => from + path.slice(to.length);
    const before = (dir: Dir): Dir => ({ ...dir, path: back(dir.path), up: dir.up ? before(dir.up) : up });
    const viewIn = (): View => 'write';
    const after = { viewIn, look: opened, apart: own.apart, stuck: new Set<string>(), absent: [] };
    const found = guardedIn([to], own.policy, opened, { after }).then(
      items => {
        for (const item of items)
          if (was({ path: back(item.path), above: before(item.above!) })) own.known.set(item.key, item);
      },
      () => {},
    );
    run.adopted = Promise.all([run.adopted, found]);
  }

  /** 文件工具要写（含删掉、移走）这个路径，写完调交回的函数，移过来了的给它原来在哪；在跑的里它与连着建的上级本来就写得的、结束后不找的不记 */
  expectWrite(written: string): (from?: string) => void {
    const path = slashed(written);
    const itself = grantOf([path]);
    // 整份写的先写在它旁边的临时文件里，再改名换上
    const staged = matching([stagedIn(dirname(path))]);
    const grant: Grant = (at, dir, apart) => itself(at, dir, apart) || staged(at);
    const writing = [path, grant] as const;
    this.#writing.add(writing);
    /** 连同它一起建的各级上级 */
    const above: string[] = [];
    // 盘符自己也可以不在
    for (let at = dirname(path); dirname(at) !== at && gone(at); at = dirname(at)) above.push(at);
    for (const { own, grants } of this.#runs) {
      const already = (at: string, dir: boolean) => own && isOpen(own.look(at, dir));
      if (!own || (within(own.roots, path) && !(already(path, false) && above.every(at => already(at, true)))))
        grants.set(...writing);
      // 别的程序以改名的方式换掉过的，按此刻的那一个认：写完之后还是它的不算没了
      for (const [key, item] of own?.known ?? [])
        if (within([path], item.path)) own!.known.set(key, { ...item, id: nowAt(item.path) ?? item.id });
    }
    return source => {
      this.#writing.delete(writing);
      const from = source === undefined ? undefined : slashed(source);
      // 原处此刻有没有东西不看：移走之后，盯着它的程序马上就能再建一个
      if (from !== undefined) this.#relocate(from, path);
      this.#relocate(path);
    };
  }

  async #start(given: Omit<Launch, 'policy'>): Promise<SpawnHandle> {
    const { command, signal } = given;
    // 找路径之前就记上：找过之后别处批的也要知道
    const running = [...this.#runs].flatMap(({ own }) =>
      own ? [[own.key, own.grant] as const, ...approvals(own.policy)] : [],
    );
    const grants = new Map([...running, ...this.#writing]);
    const run: Run = {
      scanned: 0,
      launched: 0,
      begun: BigInt(Date.now() + 1) * 1_000_000n,
      grants,
      undone: [],
      shifted: false,
      adopted: Promise.resolve(),
    };
    this.#runs.add(run);
    let why: unknown;
    // 有一次认出路径在变的就写它：启动程序自己报的错，多半也是这样来的
    const failed = (err: unknown): undefined => {
      if (!(why instanceof Moving)) why = err;
    };
    try {
      for (let tried = 0; ; tried++) {
        signal.throwIfAborted();
        if (tried === TRIES) throw why instanceof Moving ? why : new TextError(t('notRun', { reason: textOf(why) }));
        await untilAborted(diskAnswers(command.cwd), signal);
        const asked = policyOf(command);
        const policy = await untilAborted(this.#reachable(asked), signal);
        const launch = { ...given, policy };
        // 它建目录、开转发，停用时要等它做完再收；之后的都只看盘，断开的网络盘上查一处可以一直不返回
        const surroundings = await this.surround(launch);
        const layout = await untilAborted(this.#layout(launch, run, surroundings), signal).catch((err: unknown) => {
          if (!(err instanceof Moving)) throw err;
          return failed(err);
        });
        if (!layout) continue;
        const { start, viewIn } = await this.prepare(launch, layout);
        // 不在的话，Linux 上报的是没有 bubblewrap，再来几遍也一样；Windows 上的组件不报错，把命令放到系统目录里跑
        if (!(await stat(command.cwd).catch(() => undefined))?.isDirectory())
          throw new TextError(t('noCwd', { path: command.cwd }));
        const { look, openings, roots, absent, before } = layout;
        // 找路径与起都要等，等的期间盘上挪过东西、链接换了指向、档位改了的不放行。放行与记成在跑的在一拍里：之后盘上变了什么都按在跑的改
        const release = () => {
          if (run.shifted || !before.every(asLinked) || JSON.stringify(policyOf(command)) !== JSON.stringify(asked))
            return false;
          // 找过之后别处删掉的不算原来就有：在原处再建的是它建的
          for (const [key, { path }] of layout.known) if (gone(path)) layout.known.delete(key);
          run.own = {
            ...layout,
            viewIn,
            key: JSON.stringify([policy, openings]),
            grant: (path, dir) =>
              !within(policy.approvedWrite, path) &&
              !openings.some(each => same(each, path)) &&
              isOpen(look(path, dir)),
            apart: apartBy(policy.writeDeny),
            roots: [...roots, ...absent],
          };
          run.launched = ++this.#clock;
          this.#grant(run.own.key, run.own.grant);
          for (const [path, grant] of approvals(policy)) this.#grant(path, grant);
          return true;
        };
        const handle = await start(release).then(handle => handle ?? failed(new Moving()), failed);
        if (!handle) {
          run.own = undefined;
          // 挪过东西的、要绑的又少了几项的不算一次：挪得完、少得完
          if (run.shifted || dropChanged(run, layout)) tried--;
          continue;
        }
        const finished = this.#track(this.#finish(handle, run, signal, command).finally(() => this.#runs.delete(run)));
        return Object.assign(Object.create(handle) as SpawnHandle, { wait: () => finished });
      }
    } finally {
      if (!run.own) this.#runs.delete(run);
    }
  }

  /** 等在起的与在跑的命令都收完尾（它们随这次激活的信号中止，此后不再起） */
  async close(): Promise<void> {
    while (this.#running.size > 0) await Promise.allSettled(this.#running);
  }

  /** policy 的各个根里去掉在的盘不回话的：之后哪一步碰到它都停在那里，占着线程，几条命令就占满整个进程读写文件的那几个 */
  async #reachable(policy: SandboxPolicy): Promise<SandboxPolicy> {
    const { write, approvedWrite, dirs, readWithin } = policy;
    const live = new Set(await this.#answering([...write, ...dirs, ...(readWithin ?? [])]));
    const kept = (roots: readonly string[]) => roots.filter(root => live.has(root));
    return {
      ...policy,
      write: kept(write),
      approvedWrite: kept(approvedWrite),
      dirs: kept(dirs),
      ...(readWithin && { readWithin: kept(readWithin) }),
    };
  }

  /** paths 里 {@link answering} 的，别的记 warn */
  #answering(paths: readonly string[]): Promise<string[]> {
    return answering(paths, reason =>
      this.logger.warn(`沙箱：${toSource(textOf(reason))}。命令照起，那里受保护的先不盖，也写不进`),
    );
  }

  async #layout(
    launch: Launch,
    run: Run,
    { areas, skipped, never, hidden: more, listening, ...system }: Surroundings,
  ): Promise<Layout> {
    const { policy, signal } = launch;
    const refused = await socketsIn(policy.approvedWrite.filter(path => !within(policy.unixSockets, path)));
    if (refused.length > 0) throw new TextError(t('socket', { paths: refused }));
    const { roots: writable, openings, absent } = await writableRoots(policy);
    const readable = policy.readWithin && [...policy.readWithin, ...system.readable];
    // 找主目录可能要几秒，排在前面；可写的根与会话的目录最后找，找完就起：这中间盘上变了的盖不到
    const named = await this.#named(policy, readable, areas, skipped);
    const alwaysDeny = [...policy.alwaysDeny, ...never];
    const covers = [...named.filter(({ cover }) => cover), ...(await listening()).map(path => ({ path, brief: true }))];
    run.sockets ??= new Set(covers.flatMap(({ path, brief }) => (brief ? [path] : [])));
    const covered = covers.filter(({ path, brief }) => !brief || run.sockets!.has(path));
    const hidden: PathRule[] = [...more, ...covered.map(({ path }) => ({ path }))];
    const rules = [...policy.readDeny, ...alwaysDeny, ...hidden];
    const look = viewer({ ...policy, alwaysDeny }, { readable, hidden, openings });
    // 在别的盖住的里面的不要紧
    const stuck = named.find(({ path, mountable }) => !mountable && look(dirname(path), true).view !== 'hidden');
    if (stuck) {
      // 照提示改了名的，下一条命令要重新找才知道
      this.#found.clear();
      throw unmountable(stuck.path);
    }
    // 只批了写、读仍要批的：绑上去就读得到，盖住就写不了，分不开。不照着多放，叫它连读一起申请
    const writeOnly = policy.approvedWrite.filter(matching(rules));
    if (writeOnly.length > 0) throw new TextError(t('writeOnly', { paths: writeOnly.map(native) }));
    const exact = rules
      .flatMap(rule => [rule, ...(rule.except ?? [])])
      .flatMap(each => ('path' in each ? [each.path] : []));
    const located = await existing(
      [
        ...writable,
        ...(readable ?? []),
        // 只看不写的命令里不在上面两样里
        ...policy.dirs,
        ...(await this.#answering(exact)),
        ...named.map(({ path }) => path),
      ],
      // 可写的根以外、为建批过的新文件打开的目录自己换不得：它的上级也打开了时，不绑住就挪得走
      (path, dir) => {
        const own = look(path, dir);
        return own.view === 'write' && !within(policy.write, path) ? { ...own, fixed: true } : own;
      },
    );
    // 照盘上的写法。被进不去的目录挡着的没有放写，命令写不到那里。可写的根与会话的目录里另放开的各处也从它自己找起：它在盖住的目录里
    // 时，从上面往下找的走不到
    const opened = (among: readonly string[]) =>
      located.flatMap(({ path, view }) => (view !== 'hidden' && within(among, path) ? [path] : []));
    const present = located.flatMap(({ path }) => (writable.some(root => same(path, root)) ? [path] : []));
    const roots = [...new Set([...present, ...opened(policy.write)])];
    run.shifted = false;
    const unseen = new Set<string>();
    const found = await guardedIn([...new Set([...roots, ...opened(policy.dirs)])], policy, look, { unseen, signal });
    run.scanned = ++this.#clock;
    run.first ??= new Set(found.map(placeOf));
    const { begun, first } = run;
    const early = (item: Guarded) => item.born < begun || first.has(placeOf(item));
    const before = found.filter(early);
    // 之后才有的里，要保护的没绑住，结束时照问；别的（临时文件）不当成它建的。命令写不到的会话目录里的不记：那里变了什么都与它无关
    const kept = guardedBy(policy);
    const reached = ({ path, above }: Guarded) => within(policy.write, path) || openings.includes(above?.path ?? '');
    const known = new Map(
      found.filter(reached).flatMap(item => (early(item) || !kept(item) ? [[item.key, item]] : [])),
    );
    return {
      ...{ look, policy, roots, openings, absent, located, known, before },
      unseen: [...unseen].filter(path => within(policy.write, path)),
    };
  }

  /**
   * 可写的根与会话的目录以外（这两样由 guardedIn 现找）按名字读不得的各项：读的根或用户主目录、elsewhere、规则锚着的目录与规则里又放行的
   * 各处（受保护的目录整个中规则，找到它就不往里走；这个会话自己看不到的不找：那是别的会话的地方）。找过的管 NAMED_FOR_MS，期间新
   * 出现的盖不到
   */
  async #named(
    policy: SandboxPolicy,
    readable: readonly string[] | undefined,
    elsewhere: readonly string[],
    skipped: readonly string[] = [],
  ): Promise<Named[]> {
    const { readDeny, readWithin, write, dirs } = policy;
    const look = viewer(policy, { readable });
    // 去掉写成具体位置的例外：它们随会话变，找到的各项在这个会话里是什么样子由 viewer 判。按名字放行的留着：放行的是目录时要往里找
    const rules = readDeny.map(
      ({ except = [], byName: _, ...rule }): PathRule => ({
        ...rule,
        except: except.filter(each => !('path' in each)),
      }),
    );
    const anchors = rules.flatMap(rule => ('under' in rule && !within(['/proc'], rule.under) ? [rule.under] : []));
    const reopened = readDeny
      .flatMap(rule => rule.except ?? [])
      .flatMap(each => ('path' in each ? [each.path] : []))
      .filter(path => look(path, true).view !== 'hidden');
    // 主目录自己可以是链接：从链接往下找，什么都找不到
    const user = await diskAnswers(homedir())
      .then(() => realOf(homedir()))
      .catch(() => slashed(homedir()));
    const homes = readWithin ?? [user];
    const left = skipped.map(name => inside(user, name));
    // 默认可读时，Windows 上放开的只有本机的盘：在网络位置的读不到，不隔着网络找
    const fixed = [...homes, ...elsewhere, ...anchors].filter(path => readable || !path.startsWith('//'));
    const ours = [...write, ...dirs];
    const areas = [...new Set([...fixed, ...reopened])].filter(path => !within(ours, path));
    const nested = [...new Set([...fixed, ...reopened])];
    // 整个中了这一条的，是例外放行的那一处：这一条在它里面不算
    const rulesIn = (area: string) => rules.filter(rule => !matching([rule])(area));
    const now = Date.now();
    for (const [key, { at }] of this.#found) if (now - at >= NAMED_FOR_MS) this.#found.delete(key);
    const remembered = async (area: string): Promise<Named[]> => {
      // 会话的目录里写成具体位置的规则与又放行的各处，各个会话不同、批一次就变：不写进键里，在里面找到的本来就不要
      const own = dirs.filter(dir => within([area], dir));
      const mine = rulesIn(area).filter(
        rule => !('path' in rule) || (within([area], rule.path) && !within(own, rule.path)),
      );
      const hit = matching(mine);
      // 套在它里面的各自找（可写的由 guardedIn 找），不找两遍。中了规则的本来就不往里走，不写进键里：批过读的换一处就要重找
      const inner = nested.filter(each => each !== area && within([area], each) && !within(own, each) && !hit(each));
      const key = JSON.stringify([area, mine, inner]);
      let known = this.#found.get(key);
      if (!known) {
        known = {
          at: now,
          items: namedIn(area, hit, { signal: this.activation, skipped: [...left, ...inner] }),
        };
        this.#found.set(key, known);
        known.items.catch(() => this.#found.delete(key));
      }
      return known.items;
    };
    const found = await Promise.all((await this.#answering(areas)).map(remembered));
    return found.flat().filter(({ path }) => !within(ours, path));
  }

  /** 等命令结束，停掉它留在后台的，再查新出现的受保护项；没批的写在错误输出的开头 */
  async #finish(handle: SpawnHandle, run: Run, signal: AbortSignal, command: SandboxCommand): Promise<ExecResult> {
    const result = await handle.wait();
    command.ended?.();
    // 中止的不在这里杀：进程服务已对整组发过 SIGTERM，宽限后自己升到 SIGKILL
    if (!signal.aborted) handle.kill('SIGKILL');
    await this.emptied(handle);
    // 只看不写的不查：它写得到的只有本会话临时区，那里新出现的是同时在跑的别的命令建的，由那一条结束时问
    const settled =
      !command.readOnly &&
      (await this.#settle(run, command).catch(
        (err: unknown) => `[沙箱：命令结束后没查成有没有新建受保护的文件：${toSource(textOf(err))}]`,
      ));
    if (settled) this.logger.warn(settled);
    const others =
      run.undone.length > 0 &&
      `[沙箱：这条命令跑着的时候，别的命令结束时查出没批准的受保护位置：${listed(run.undone)}]`;
    if (!settled && !others) return result;
    return { ...result, stderr: [settled, others, result.stderr].filter(Boolean).join('\n') };
  }

  /**
   * first 是再找一遍时给的，都是 {@link whichOf}：refused 答过不留，不再问；seen 是头一遍看到的。再找时新出现的只管 seen 里的与它们里面的：
   * 别的程序可以不停地建了又删
   */
  async #settle(
    run: Run,
    command: Pick<SandboxCommand, 'approveCreated'>,
    first?: { readonly seen: ReadonlySet<string>; readonly refused: ReadonlySet<string> },
  ): Promise<string | undefined> {
    const own = run.own!;
    // 等的时候别的命令、文件工具随时在改 known
    const { look, viewIn, policy, openings, absent, apart, known } = own;
    const unseen = new Set(own.unseen);
    // 为建批过的新文件打开的是放临时文件的共用目录时，只查批过的与连着建的上级里面：别处随时有别的程序的临时文件，也没有谁会自动执行
    const shared = await Promise.all(SHARED.map(dir => realOf(dir).catch(() => dir)));
    const inside = (root: string) =>
      topmost([...openings, ...policy.approvedWrite].filter(path => path !== root && within([root], path)));
    const wanted = (root: string) => within(policy.write, root) || !shared.includes(root);
    const roots = [
      ...new Set(
        own.roots.filter(root => !absent.includes(root)).flatMap(root => (wanted(root) ? [root] : inside(root))),
      ),
    ];
    const { granted, opened } = since(run, own);
    // 原来的链接，装着它的目录删掉、在原处重建了的：按路径认
    const rebuilt = new Map<string, Guarded>();
    const original = ({ key, path }: Guarded) => known.get(key) ?? rebuilt.get(folded(path));
    /** 原来没有的；原来的目录换成了别的也算。原来的链接另查 */
    const isNew = (item: Guarded) => {
      const was = original(item);
      return !was || (was.dir && !item.dir);
    };
    // 它跑着时才有的（原来的链接换成了另一个链接的也算）、在它走得到的地方。还没有的那一级命令建得出，装着它的目录却不在可写的根里
    const appeared = (item: Guarded) => {
      const { path, link, above } = item;
      const was = original(item)?.link;
      const changed = was !== undefined && link !== undefined && link !== was;
      if (!(changed || isNew(item)) || !within([...roots, ...absent], path)) return false;
      return absent.some(each => same(each, path)) || (above !== undefined && viewIn(above) === 'write');
    };
    run.appeared = appeared;
    const stuck = new Set<string>();
    const found = await guardedIn(roots, policy, look, {
      after: { known, viewIn, look: opened, apart, stuck, absent },
      unseen,
    });
    // 找的时候刚挪过来的也在内
    await run.adopted;
    // 可写的根可以互相套着（主目录与它的 git 目录），同一处查出几份
    const after = new Map(found.map(item => [item.key, item]));
    const at = new Map(found.map(item => [folded(item.path), item]));
    for (const item of known.values())
      if (item.link !== undefined && !after.has(item.key)) rebuilt.set(folded(item.path), item);
    const seen = first?.seen ?? new Set(found.map(whichOf));
    const refused = (item: Item) => first?.refused.has(whichOf(item)) ?? false;
    const secrets = policy.readDeny.flatMap(rule => (rule.byName ? [sourceOf(rule)] : []));
    // 不只因名字像密钥而受保护的。读写都要批的在拒写里各有一条，只去掉那一条：只有写要批的里可以写着同样的
    const guarded = matching(
      policy.writeDeny.filter(rule => {
        const secret = secrets.indexOf(sourceOf(rule));
        if (secret >= 0) secrets.splice(secret, 1);
        return secret < 0;
      }),
    );
    // 只因名字像密钥的留着（见文件开头）；为批过写的新文件打开的目录不在 write 里，那里不该有命令新建的别的东西
    const appearing = [...after.values()]
      .filter(
        item =>
          isNew(item) &&
          pathOf(item).some(each => seen.has(whichOf(each))) &&
          !isOpen(item) &&
          !(item.view === 'hidden' && item.plain && !guarded(item.path) && within(policy.write, item.path)),
      )
      .sort(inOrder);
    const created = await this.#lasting(appearing);
    // 新建的目录只问它自己；里面另有规则管的另问，与事先申请写它时一样
    const fresh = new Set<string>();
    for (const { path } of created)
      if (!ancestorsOf(path).some(each => fresh.has(each) && !apart(path, each))) fresh.add(path);
    // 链接绑不住，在沙箱里换得掉、删得掉：指向变了的按记下的建回来（装着它的目录改过名的，在新的地方）
    const relinked: Unapproved[] = [];
    const links = [...known.values()].filter(({ link, path }) => link !== undefined && within(roots, path));
    const foundAt = (item: Guarded) => after.get(item.key) ?? at.get(folded(item.path));
    const there = await nowIn(links.filter(item => !foundAt(item)));
    for (const item of links) {
      const now = foundAt(item);
      // 装着它的目录没了，原处是另一个原来就有的目录整个挪过来的：那里的照它自己的算
      if (now && now.key !== item.key && known.has(now.key)) continue;
      // 没查出来的，可以是换成了批过往里写的目录
      if (now?.link === item.link || granted(item.path, !now)) continue;
      const lost = { ...(now ?? item), was: item, gone: !now };
      // 没查到、原处却有东西的，在不找的地方
      if ((!now && there.get(item) !== undefined) || (first && !refused(lost))) continue;
      // 装着它的目录命令动不了：连目录一起没了、换成了别的，是沙箱外做的
      if (now || (await isDirectory(dirname(item.path)))) relinked.push(lost);
    }
    const asked = [...created.filter(({ path }) => fresh.has(path)), ...relinked]
      .filter(item => !refused(item))
      .map(({ path }) => path);
    const kept = asked.length === 0 || (await this.#keep(asked.map(native), command.approveCreated));
    if (kept) for (const path of asked) this.#grant(path, grantOf([path]));
    // 目录里的先挪，再挪它自己
    const denied = ([...created, ...relinked] as Unapproved[])
      .filter(item => !kept || refused(item))
      .sort(inOrder)
      .reverse();
    const failed: string[] = [];
    /** 没挪开、还在原处的 */
    const left = new Set<string>();
    const done: string[] = [];
    /** 要再找一遍：里面有准了的，留着的目录里命令另建的还没问过；或要动的时候不在原处了 */
    let again = false;
    // 一处一处来：同一个目录的权限可能要先加回来、做完再改回去
    const undoing = this.#undoing.then(async () => {
      for (const item of denied) {
        const { path, dir, was } = item;
        // 问的、挪别处的期间别处准了的留着；别的命令挪开、建回来的不再动。链接是先起的、也在收尾的那条建的，不替它建回来
        const theirs = (link: Guarded) =>
          [...this.#runs].some(each => run.scanned > each.launched && each.appeared?.(link));
        const due = () =>
          !granted(path, dir) && (was ? known.get(was.key)?.link === was.link && !theirs(was) : isNew(item));
        const unmoved = (err: unknown) =>
          failed.push(`${native(path)} 没能恢复，还是现在的样子（${toSource(textOf(err))}）`);
        // 问的时候盘可以断开
        if ((await answering([path], unmoved)).length === 0) {
          left.add(whichOf(item));
          continue;
        }
        try {
          const undone = await undo(item, due);
          if (!undone) {
            again ||= dir && granted(path, dir);
            continue;
          }
          const { text, moved, lost } = undone;
          if (lost) failed.push(text);
          else done.unshift(text);
          this.#undone(run, item, moved);
          for (const other of this.#runs)
            if (other.own && other !== run && within(other.own.roots, path)) other.undone.push(text);
        } catch (err) {
          // 上级换成了链接的报 ELOOP
          const { code } = err as NodeJS.ErrnoException;
          const away = notThere({ code }) || code === 'ELOOP';
          again ||= away || err instanceof Replaced;
          if (away) continue;
          unmoved(err);
          if (!replaced(item)) left.add(whichOf(item));
        }
      }
    });
    this.#undoing = undoing;
    await undoing;
    // 后起的看到过的，可以是这条命令跑着时才有的：没挪开的（后起的正开着它里面的一处）由后起的再问、再挪；删掉了的，与没批过、换成了
    // 别的，后起的在原处再建要问。准了的链接没了仍要建回来
    for (const { own: theirs, scanned } of this.#runs) {
      if (!theirs || theirs === own || scanned <= run.launched) continue;
      const there = await nowIn([...theirs.known.values()].filter(appeared));
      for (const [key, item] of theirs.known) {
        const now = there.has(item) ? there.get(item) : null;
        const lost = now === undefined && item.link === undefined;
        const swapped = now !== null && now !== item.id && (lost || !granted(item.path, item.dir));
        if (left.has(whichOf(item)) || swapped) theirs.known.delete(key);
      }
    }
    const said = [
      failed.length + done.length > 0 &&
        `命令跑着的时候新出现或换掉了受保护的位置，没有批准：${listed([...failed, ...done])}。要写它们，申请写这些路径再执行；不是命令建的，改回原名就行`,
      stuck.size > 0 &&
        `${listed([...stuck].map(native))} 不停地被别的程序改成进不去的，里面有没有新建受保护的文件没查成`,
      unseen.size > 0 && `${listed([...unseen].map(native))} 所在的盘没有回话，里面有没有新建受保护的文件没查成`,
    ].filter(Boolean);
    const rest = again ? await this.#settle(run, command, { seen, refused: new Set(denied.map(whichOf)) }) : undefined;
    return [said.length > 0 && `[沙箱：${said.join('。')}]`, rest].filter(Boolean).join('\n') || undefined;
  }

  /**
   * items 里去掉用完就删的：还在跑的一条也写得到那里、也可能是建它的那一条时（测试的夹具），等一等，没了的不算。问不过来，没批的挪开了，
   * 那条命令还要用。一直在的照问，那一条结束时不再问
   */
  async #lasting(items: readonly Guarded[]): Promise<readonly Guarded[]> {
    const doubtful = items.filter(
      ({ above }) =>
        above && [...this.#runs].some(({ own, appeared }) => own && !appeared && own.viewIn(above) === 'write'),
    );
    const present = async (among: readonly Guarded[]) => {
      const there = await nowIn(among);
      return among.filter(item => there.get(item) === null || there.get(item) === item.id);
    };
    const until = performance.now() + BRIEF_MS;
    while (performance.now() < until && (await present(doubtful)).length > 0)
      await new Promise(resolve => setTimeout(resolve, 100));
    return present(items);
  }

  /** run 查出来没批的 item 恢复了，换上去的挪成了 moved：各条命令记着的跟着改 */
  #undone(run: Run, { was, gone: _, ...item }: Unapproved, moved: Guarded | undefined): void {
    for (const other of this.#runs) {
      if (!other.own) {
        other.shifted = true;
        continue;
      }
      const { known, apart } = other.own;
      if (moved) {
        known.set(moved.key, moved);
        // 是目录的整个问过了，里面只有另有规则管的还没问过
        this.#adopt(other, item.path, moved.path, undefined, ({ path }) => !apart(path, item.path));
      }
      // 先起的记着的是它自己起之前的样子，与这一处无关
      if (other.scanned <= run.launched) continue;
      if (was) known.set(item.key, { ...item, dir: false, link: was.link });
      else known.delete(item.key);
    }
  }

  /** 问留不留；没有人可问、问的时候出错、本插件正在停的，不留 */
  async #keep(paths: readonly string[], approve: SandboxCommand['approveCreated']): Promise<boolean> {
    if (!approve || this.activation.aborted) return false;
    try {
      return await untilAborted(approve(paths), this.activation);
    } catch (err) {
      if (!this.activation.aborted)
        this.logger.warn(`沙箱：问新建的受保护文件留不留时出错，按不留处理：${toSource(textOf(err))}`);
      return false;
    }
  }
}

/** 去掉套在另一处里面的 */
const topmost = (paths: readonly string[]): string[] =>
  paths.filter(path => !paths.some(each => each !== path && within([each], path)));

/** 上级排在下级前面 */
const inOrder = (a: Item, b: Item): number => (order(a.path) < order(b.path) ? -1 : 1);

/** 看得到、写得了，也换得掉 */
const isOpen = ({ view, fixed }: ReturnType<Viewer>) => view === 'write' && !fixed;

/** 等 work 落定，signal 先中止的不等了、抛出中止的原因 */
async function untilAborted<T>(work: Promise<T>, signal: AbortSignal): Promise<T> {
  let onAbort = () => {};
  const aborted = new Promise<never>((_, reject) => {
    onAbort = () => reject(signal.reason);
    if (signal.aborted) onAbort();
  });
  signal.addEventListener('abort', onAbort, { once: true });
  try {
    return await Promise.race([work, aborted]);
  } finally {
    signal.removeEventListener('abort', onAbort);
  }
}

/** 各程序放临时文件的共用目录。按名字认，不看权限：命令改得了自己的目录的权限 */
const SHARED = ['/tmp', '/var/tmp', '/dev/shm'];

/** 此刻在 path 的是哪一个；没有的是 undefined，查不了的是 null */
function nowAt(path: string | Buffer): string | null | undefined {
  try {
    const own = lstatSync(path, { bigint: true, throwIfNoEntry: false });
    return own && idOf(own);
  } catch {
    return null;
  }
}

/**
 * items 各处此刻是哪一个，同 {@link nowAt}，所在的盘不回话的也是 null。只能在一拍里做完的都在主线程上当场看，盘断开着时看一下，整个进程就
 * 停在那里：先问过再看
 */
async function nowIn(items: readonly Guarded[]): Promise<ReadonlyMap<Guarded, string | null | undefined>> {
  const live = new Set(
    await answering(
      items.map(({ path }) => path),
      () => {},
    ),
  );
  return new Map(items.map(item => [item, live.has(item.path) ? nowAt(under(item.parent, item.name)) : null]));
}

/** 原处没有它了，或换成了另一个；此刻查不了的不算 */
function replaced({ parent, name, id }: Pick<Guarded, 'parent' | 'name' | 'id'>): boolean {
  const now = nowAt(under(parent, name));
  return now !== null && now !== id;
}

/** root 到 path 的各级目录；有一级此刻查不了的，从它下面一级算起 */
function levelsTo(path: string, root: string): Dir | undefined {
  const up = same(path, root) ? undefined : levelsTo(dirname(path), root);
  try {
    const { dev, ino, birthtimeNs } = lstatSync(path, { bigint: true });
    return { path, id: idOf({ dev, ino }), born: birthtimeNs, up };
  } catch {
    return undefined;
  }
}

/** 链接此刻还是那个指向；不是链接的不看 */
function asLinked({ link, parent, name }: Guarded): boolean {
  if (link === undefined) return true;
  try {
    return targetOf(readlinkSync(under(parent, name))) === link;
  } catch {
    return false;
  }
}

/** 同 {@link missing}，当场看 */
const gone = (path: string): boolean => nowAt(path) === undefined;

const notThere = ({ code }: Pick<NodeJS.ErrnoException, 'code'>): boolean => code === 'ENOENT' || code === 'ENOTDIR';

/** 要挪开的，原处已经是另一个了 */
class Replaced extends Error {}

/** 查出来的一处，与装着它的各级目录 */
const pathOf = (item: Guarded): ReadonlyArray<Pick<Item, 'id' | 'born'>> => {
  const path: Array<Pick<Item, 'id' | 'born'>> = [item];
  for (let at = item.above; at; at = at.up) path.push(at);
  return path;
};

const isDirectory = (path: string): Promise<boolean> =>
  lstat(path).then(
    own => own.isDirectory(),
    () => false,
  );

/** 盘上没有 path；此刻查不了的不算没有 */
export const missing = (path: string): Promise<boolean> => lstat(path).then(() => false, notThere);

/** paths 里自己就是 socket 的 */
async function socketsIn(paths: readonly string[]): Promise<string[]> {
  const own = await Promise.all(paths.map(path => lstat(path).catch(() => undefined)));
  return paths.filter((_, i) => own[i]?.isSocket());
}

/**
 * 可写的各根里已经在的，与批过写、现在还没有的要从哪里建：
 * - Linux 上没有的绑不了：最近的已有上级也放写（里面别的各项照自己的样子绑回去），它与还没有的各级上级记进 openings；
 * - Windows 上规则写的是路径，没有的也写得：最上面还没有的那一级记进 absent，已有的上级不动，它下面还没有的各级上级记进 openings。
 *   已有的上级换成了链接的不放。
 *
 * 会话自己的根不在盘上的（附加目录删掉了、所在的磁盘没挂上）不为它打开上级；还没插上的设备也不：沙箱里的 /dev 是另挂的，在那里建不出它
 */
async function writableRoots({
  write,
  approvedWrite,
}: Pick<SandboxPolicy, 'write' | 'approvedWrite'>): Promise<Record<'roots' | 'openings' | 'absent', string[]>> {
  const roots = new Set<string>();
  const openings = new Set<string>();
  const absent = new Set<string>();
  for (const root of write) {
    const levels: string[] = [];
    let at = root;
    while (dirname(at) !== at && (await missing(at))) {
      levels.push(at);
      at = dirname(at);
    }
    const top = levels.at(-1);
    if (top === undefined) roots.add(root);
    else if (approvedWrite.includes(root) && (within([SHM], at) || !within(['/dev'], at))) {
      if (process.platform === 'win32') {
        const real = await realOf(at).catch(() => '');
        if (!same(at, real)) continue;
        absent.add(inside(real, basename(top)));
      } else {
        roots.add(at);
        openings.add(at);
      }
      for (const path of levels.slice(1)) openings.add(path);
    }
  }
  return { roots: [...roots], openings: [...openings], absent: [...absent] };
}

/**
 * 在目录里改它的各项；命令把它改成写不得、进不得的，先加回权限，做完改回去。Windows 上权限不在这几位里，改得了里面的各项、改不了它自己属性
 * 的（普通用户的 C 盘根）也有
 */
const inWritable = <T>(dir: string | Buffer, call: (at: string) => Promise<T>): Promise<T> =>
  inDir(dir, async at => {
    const mode = (await stat(at)).mode & 0o7777;
    if (process.platform === 'win32' || (mode & 0o300) === 0o300) return call(at);
    await chmod(at, mode | 0o300);
    try {
      return await call(at);
    } finally {
      await chmod(at, mode);
    }
  });

/** 名字最长这么多字节 */
const NAME_MAX = 255;

/** 改名挪开，交回挪开之后的名字。.env 打头的加上后缀照样中规则：里面可以是用户自己的密钥，挪开了也不让之后的命令读 */
function putAside(at: string, name: string | Buffer): string | Buffer {
  for (let n = 1; ; n++) {
    const tail = `.blocked${n > 1 ? `-${n}` : ''}`;
    const aside = nameOf(Buffer.concat([Buffer.from(name).subarray(0, NAME_MAX - tail.length), Buffer.from(tail)]));
    if (lstatSync(under(at, aside), { throwIfNoEntry: false })) continue;
    renameSync(under(at, name), under(at, aside));
    return aside;
  }
}

/** 建一个链接。Windows 上没开开发人员模式的普通用户建不了符号链接，只建得了指到目录的联接，指向要写成绝对的 */
function link(target: string, at: string | Buffer): void {
  try {
    symlinkSync(target, at);
  } catch (err) {
    const junction = isAbsolute(target) && statSync(target, { throwIfNoEntry: false })?.isDirectory();
    if ((err as NodeJS.ErrnoException).code !== 'EPERM' || !junction) throw err;
    symlinkSync(target, at, 'junction');
  }
}

/**
 * 没批的一处：新出现的改名挪开，换掉、删掉了的链接照原来的指向建回来。交回做了什么，与挪开的此刻是哪一处（没有要建回来的指向），lost 是
 * 链接没能建回来；due 说不用动了、别处已经恢复了的没有结果；要挪开的不在原处了，照系统报的抛。从问 due 到做完在一拍里：文件工具先说要写哪里、
 * 再写，要么 due 知道，要么写在做完之后
 */
const undo = (
  item: Unapproved,
  due: () => boolean,
): Promise<{ readonly text: string; readonly moved?: Guarded; readonly lost?: boolean } | undefined> =>
  inWritable(item.parent, async at => {
    if (!due()) return undefined;
    const { was, gone = false, link: _, ...own } = item;
    const relink = was?.link;
    const { path, name, id, holder } = own;
    const here = under(at, name);
    const now = lstatSync(here, { bigint: true, throwIfNoEntry: relink === undefined });
    if (relink !== undefined && now?.isSymbolicLink() && targetOf(readlinkSync(here)) === relink) return undefined;
    // 换上去的可以已经被别的命令挪开了：链接照样建
    if (now && (gone || idOf(now) !== id)) throw new Replaced('已经不是查出来的那一个了');
    let moved: Guarded | undefined;
    if (now) {
      const aside = putAside(at, name);
      moved = { ...own, name: aside, path: inside(dirname(path), String(aside)), key: keyOf(holder, aside) };
    }
    if (relink === undefined) return { text: `${native(path)} 改名为 ${moved && native(moved.path)}`, moved };
    let done = '换回原来的链接';
    let lost = false;
    try {
      link(relink, here);
    } catch (err) {
      done = `原来是指到 ${relink} 的链接，没能建回来（${toSource(textOf(err))}）`;
      lost = true;
    }
    return { text: `${native(path)} ${done}${moved ? `，换上去的改名为 ${native(moved.path)}` : ''}`, moved, lost };
  });

/** 几处写成一段，至多逐处写 {@link TOLD} 处 */
const listed = (texts: readonly string[]): string =>
  `${texts.slice(0, TOLD).join('；')}${texts.length > TOLD ? `；另有 ${texts.length - TOLD} 处` : ''}`;
