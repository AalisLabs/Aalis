// ════════════════════════════════════════════════════════════
// 一份改动记录。经视图动过的每样东西记一条：这一轮之前在哪，现在在哪，原内容的备份。回滚只看这些（见 revert.ts），不看当中是怎样一步
// 一步过来的。
//
// 在哪，记成在哪个也记着的目录里、在它里面的哪里：目录挪到哪里，里面的跟到哪里。
//
// 命令动过什么不经视图，这里看不到，只在再动到那里时与收尾时认：没有备份的认磁盘上的编号与建立时间，有备份的与新建的，那个路径上还是
// 文件（目录）就算它。没有备份的不在记着的地方了，先不算它没了，收尾时找。路径都是磁盘上的写法，大小写与组合写法不同的算不算同一处由
// 磁盘答，不自己推。
//
// 收尾时后台的命令可能还在动：每一趟里各处只看一次，在不在与什么样子都照这一次看到的；连着两趟看到的一样，才是收尾时的样子。
// ════════════════════════════════════════════════════════════

import { basename, dirname, join, parse, sep } from 'node:path';
import { foldPath } from '@aalis/api-reach';
import type { LocalItem, MutationReader, MutationRecorder, RenewedFile } from '@aalis/api-storage';
import type { TextRef } from '@aalis/schema-i18n';
import { isInside, isSame, type Kind, kindOf, look, onDisk, type PathState, stateOf } from './path-state.js';
import { PathTree } from './path-tree.js';
import { t } from './texts.js';

/** 经视图动过的一样东西：原有的有 home，经视图新建的有 created，两样都没有的是命令放的 */
export interface Item {
  kind: Kind;
  /** 这一轮之前的路径 */
  home?: string;
  created?: true;
  /** 现在的路径，收尾时写；没了的，是记着它最后在的那里 */
  at: string;
  /** 没了：删掉了，或被命令删掉、换掉、移走了 */
  gone?: true;
  /** 改动之前的内容的备份文件名（相对于回合目录）。新建的、不是文件的没有 */
  blob?: string;
  /** 经视图最后一次写它（没写过的是第一次移它）之后，命令又换过、改过它：里面的不是经视图写的 */
  foreign?: true;
  /** 第一次动它之前的权限位 */
  mode?: number;
  /** 没有备份就移走的文件那时的大小与修改时间 */
  size?: number;
  mtime?: string;
  /** 回不到原样的原因；回滚时原样放进 RollbackResult.errors */
  skipped?: TextRef;
}

/** 一次改动之前新存下的备份：那一份文件的编号、大小、权限位与修改时间，与备份文件名（相对于回合目录） */
export interface Saved extends Pick<LocalItem, 'id' | 'size' | 'mode' | 'mtime'> {
  blob: string;
}

/** 一次改动，给列出改过的路径与旧版本用 */
export interface FileChange {
  /** 改动的时刻（{@link stamp}） */
  at: number;
  /** 真实路径 */
  path: string;
  /** write 是覆盖已有的，write-new 是新建，delete 是删除，rename 是改名或移动，mkdir 是新建目录，rmdir 是删空目录 */
  action: 'write' | 'write-new' | 'delete' | 'rename' | 'mkdir' | 'rmdir';
  /** rename 的目标路径；别的动作没有 */
  toPath?: string;
  /** 动的是这一轮新建的 */
  created?: true;
  /** 动的那一样的备份 */
  blob?: string;
  /** 这一次改动新存下的备份；这一轮存过它的、存不下的没有 */
  saved?: Saved;
  /** 移动时另写了一份换上的各个文件，按原来的编号记换上的（见 {@link RenewedFile}） */
  renewed?: Record<string, string>;
}

let latest = 0;
/** 此刻（毫秒），一个进程里一次比一次晚：各份记录的改动合在一起按它排，同一毫秒里做的、时钟往回拨过的也分得出先后 */
export function stamp(): number {
  latest = Math.max(Date.now(), latest + 1);
  return latest;
}

/** 回滚要比的各路径（{@link placesOf}）的样子，按路径记；记的时候读不出的没有这一项 */
export type PathStates = Record<string, PathState>;

/** 空目录删掉了、没有别的原因回不来的：照原来的权限位建回来 */
export const isEmptied = ({ kind, home, gone, skipped }: Item): boolean =>
  kind === 'directory' && home !== undefined && gone === true && skipped === undefined;

/** 给一条要回到的路径，交回它，在移走了的目录里的连同它此刻在那个目录里的位置 */
function homesOf(items: readonly Item[]): (home: string) => string[] {
  const dirs = new PathTree<Item>();
  for (const item of items) if (!item.gone && item.home !== undefined) dirs.add(item.home, item);
  return home => {
    const dir = dirs.over(home).at(-1);
    return dir ? [home, dir.at + home.slice(dir.home!.length)] : [home];
  };
}

/**
 * 回滚要动的各处：东西现在的路径与要回到的路径，后一处在移走了的目录里的，连同它此刻在那个目录里的位置。新建的目录空了才删，不算在内；
 * 已经在原处、没有备份的没有要动的
 */
export function placesOf(items: readonly Item[]): string[] {
  const paths = new Set<string>();
  const spread = homesOf(items);
  for (const item of items) {
    const { kind, home, created, at, gone, blob } = item;
    if (!gone && (blob !== undefined || (created && kind === 'file') || (home !== undefined && home !== at)))
      paths.add(at);
    if (home === undefined || !(blob !== undefined || isEmptied(item) || (!gone && home !== at))) continue;
    for (const path of spread(home)) paths.add(path);
  }
  return [...paths];
}

/** 一样东西经视图建出来的目录（现在的路径，之前没有）或删掉的空目录（原处，之前有）；别的没有 */
const dirOf = (item: Item): { path: string; was: boolean; mode?: number } | undefined => {
  if (item.kind === 'directory' && item.created && !item.gone) return { path: item.at, was: false };
  return isEmptied(item) ? { path: item.home!, was: true, mode: item.mode } : undefined;
};

/** 给一条这份记录之前的路径，交回那里的此刻在哪：移走了的在移到的那里，在移走了的目录里的在那个目录里的同一处 */
function movesOf(items: readonly Item[]): (path: string) => string {
  const spread = homesOf(items);
  const moved = new Map(items.flatMap(({ home, at, gone }) => (home === undefined || gone ? [] : [[home, at]])));
  return path => moved.get(path) ?? spread(path).at(-1)!;
}

/**
 * 一轮的记录；undo 是单独回滚过它的撤销记录，rolledAt 是回滚完的时刻，undone 是已经撤销过了；rewound 是撤销过的几次各从什么时刻回滚着、到什么
 * 时刻撤销
 */
interface Turn {
  startedAt: number;
  items: Item[];
  undo?: { rolledAt: number; items: Item[]; undone?: true };
  rewound?: Array<{ from: number; to: number }>;
}

/**
 * 文件回滚过、还没撤销的。回滚时什么都没动的（建的目录里还有之后一轮的）记录是空的，只给 {@link afterRollbacks} 看；撤销过的也是空的：都
 * 没有可撤销的，照样能再回滚
 */
export const isRolledBack = <T extends Turn>(turn: T): turn is T & { undo: NonNullable<T['undo']> } =>
  (turn.undo?.items.length ?? 0) > 0;

/** turn 最近一次变的时刻：回滚着的是那次回滚，没有回滚着的是上一次撤销，都没有的是它开始 */
export const changedAt = (turn: Turn): number =>
  isRolledBack(turn) ? turn.undo.rolledAt : Math.max(turn.startedAt, turn.rewound?.at(-1)?.to ?? 0);

/** turn 在 at 那一刻回滚着 */
export const rolledBackAt = ({ undo, rewound = [] }: Turn, at: number): boolean =>
  (undo !== undefined && !undo.undone && undo.rolledAt <= at) || rewound.some(({ from, to }) => from <= at && at < to);

/**
 * 要回滚的一轮 turn 的记录，照比它早的几轮在它之后单独回滚过的改准。那几轮移走的目录移回了，记在里面的各处跟着换。那几轮建的目录，回滚时
 * 里面还有这一轮放的，没删，空了也删。那几轮删掉的空目录，回滚时由这一轮放在那里的顶着，没建回：这一轮建的留着，别的撤掉之后建回。
 * earlier 是比它早的各轮，按先后
 */
export function afterRollbacks(
  turn: Turn & { after: PathStates },
  earlier: readonly Turn[],
): { items: Item[]; after: PathStates } {
  /** 看过的几轮回滚时移动的，按回滚的先后 */
  const undone: Array<{ each: Turn; rolledAt: number; moved: (path: string) => string }> = [];
  /** startedAt 开始的一轮记下的 path 此刻在哪。它开始时就回滚着的几轮，它记的已经是移回之后的 */
  const now = (path: string, startedAt: number) =>
    undone.reduce((at, { each, moved }) => (rolledBackAt(each, startedAt) ? at : moved(at)), path);
  /** 没撤完的各处，那几轮之前有没有：几轮都动过的照最早的 */
  const left = new Map<string, { was: boolean; mode?: number }>();
  for (const each of earlier) {
    const { startedAt, items } = each;
    const undo = each.undo?.undone ? undefined : each.undo;
    const homes = items.map(({ home }) => home && now(home, startedAt));
    if (undo) {
      undone.push({ each, rolledAt: undo.rolledAt, moved: movesOf(undo.items) });
      undone.sort((a, b) => a.rolledAt - b.rolledAt);
      // 这一轮开始时就回滚着的，这一轮看到的已经是回滚之后
      if (rolledBackAt(each, turn.startedAt)) continue;
    }
    for (const [i, item] of items.entries()) {
      const home = homes[i];
      const at = now(item.at, startedAt);
      const dir = dirOf({ ...item, home, at });
      if (undo && dir && !left.has(dir.path)) left.set(dir.path, dir);
      // 没回滚的一轮动过的，由它定
      if (!undo) for (const path of [home, at]) if (path !== undefined) left.delete(path);
    }
  }
  const here = (path: string) => now(path, turn.startedAt);
  const recorded = turn.items.map((item): Item => ({ ...item, home: item.home && here(item.home), at: here(item.at) }));
  const moved = movesOf(recorded);
  const items = recorded.filter(item => {
    const dir = dirOf(item);
    return !dir || (left.get(dir.path) ?? dir).was === dir.was;
  });
  const after: PathStates = Object.fromEntries(Object.entries(turn.after).map(([path, state]) => [here(path), state]));
  for (const [path, { was, mode }] of left) {
    const at = moved(path);
    // 这一轮没有移走它、也没有放东西进去的不看
    if (at === path && !recorded.some(item => isInside(at, item.at))) continue;
    if (was) after[at] ??= { kind: 'absent' };
    items.push(
      was ? { kind: 'directory', home: path, at: path, gone: true, mode } : { kind: 'directory', created: true, at },
    );
  }
  return { items, after };
}

/** 一轮改过的各处：记录里的与回滚时动的 */
const touchedBy = ({ items, undo }: Turn): string[] =>
  [...items, ...(undo?.items ?? [])].flatMap(({ home, at }) => (home === undefined ? [at] : [home, at]));

/**
 * turns 里回滚着、与 turn 动过同一处的：是同一处，或一处在另一处里面。从最近变的一轮往前看，它回滚时与它自己移动过的，turn 动过的各处连同
 * 移动之前在哪再往前找：更早的几轮，记的是那时的写法
 */
export function sharing<T extends Turn>(turn: Turn, turns: readonly T[]): T[] {
  const places = new Set(touchedBy(turn));
  const found: T[] = [];
  for (const each of [...turns].sort((a, b) => changedAt(b) - changedAt(a))) {
    if (isRolledBack(each)) {
      const its = new PathTree<string>();
      for (const path of touchedBy(each)) its.add(folded(path), path);
      if ([...places].map(folded).some(path => its.over(path).length > 0 || its.under(path).length > 0))
        found.push(each);
    }
    for (const items of [each.undo?.items ?? [], each.items]) {
      const back = items.flatMap(({ home, at, ...item }) =>
        home === undefined || home === at ? [] : [{ ...item, home: at, at: home }],
      );
      if (back.length === 0) continue;
      const before = movesOf(back);
      for (const path of [...places]) places.add(before(path));
    }
  }
  return found;
}

const keys = new Map<string, string>();

/** 折叠一次要零点几微秒，一轮里每次改动都要与记着的比一遍，记住折叠过的，满了重来 */
function folded(path: string): string {
  let key = keys.get(path);
  if (key === undefined) {
    if (keys.size >= 10_000) keys.clear();
    key = foldPath(path);
    keys.set(path, key);
  }
  return key;
}

/** 没了的回不来的原因：原有的又没有备份 */
const unsaved = ({ home, blob, skipped }: Item): TextRef | undefined =>
  skipped ?? (home !== undefined && blob === undefined ? t('movedThenGone') : undefined);

/** 没有备份的，此刻与记下的不同：文件比大小、修改时间与权限位，目录只比权限位 */
const altered = ({ kind, size, mtime, mode }: Item, now: LocalItem): boolean =>
  now.mode !== mode || (kind === 'file' && (now.size !== size || now.mtime !== mtime));

/** 在哪：dir 里面的 rest，dir 是也记着的目录；不在记着的目录里的没有 dir，rest 是真实路径 */
interface Place {
  dir?: Spot;
  rest: string;
}
/** 记着的一样与它在哪 */
interface Spot extends Place {
  item: Item;
  /** 没有备份的、还在的，动它之前在磁盘上的：靠它认 */
  disk?: LocalItem;
  /** 新建的与有备份的文件，经视图最后一次动它之后在磁盘上的 */
  left?: LocalItem;
  /** 记在它里面的，按折叠后的 rest */
  inside: PathTree<Spot>;
  /** 第一次动它的那次改动撤回了，不再记着 */
  dropped?: true;
}
/** 看过的一处：那里此刻有的，与它是哪一样没有备份的 */
interface Sight extends Place {
  now?: LocalItem;
  known?: Spot;
}
/** 一趟里看过的各处 */
type Looks = Map<string, Promise<LocalItem | undefined>>;

/** 做完一件改动时留在一处（盘上的写法）的，没有的是删掉了、移走了 */
interface Left {
  path: string;
  now?: LocalItem;
}

/** 收尾至多看几趟：命令一直在动的，照最后一趟看到的，与那之后不同的回滚时算冲突 */
const MOST_ROUNDS = 5;

const pathOf = ({ dir, rest }: Place): string => (dir ? pathOf(dir) + sep + rest : rest);

/** spot 就是 dir，或装着它 */
const holds = (spot: Spot, dir: Spot | undefined): boolean =>
  dir !== undefined && (dir === spot || holds(spot, dir.dir));

export class Ledger {
  readonly files: FileChange[] = [];
  readonly items: Item[] = [];
  private readonly spots: Spot[] = [];
  /** 不在记着的目录里的，按折叠后的真实路径 */
  private readonly root = new PathTree<Spot>();
  /** 有 disk 的，按磁盘上的编号 */
  private readonly tracked = new Map<string, Set<Spot>>();
  /** 新建过的目录的名字，折叠过的 */
  private readonly made = new Set<string>();
  /**
   * 这一轮之前的各处里经视图动过的与它们的上级，按折叠后的写法分：动过的是 true，上级自己还没动过的是 false
   */
  private readonly before = new Map<string, Map<string, boolean>>();
  /** 存储为各次改动给的只读者与它是第几次，按折叠后的路径：一个路径经最近一次动到那里的读 */
  private readonly readers = new Map<string, { files: MutationReader; nth: number }>();
  private latest?: { files: MutationReader; nth: number };
  /** 记下了、还没报怎样了的改动 */
  private readonly doing = new Set<Promise<void>>();
  /** 排在最后的一件 */
  private last: Promise<unknown> = Promise.resolve();
  /** 这一趟里看过的：记一次改动是一趟，收尾是几趟 */
  private looks: Looks = new Map();
  /** 每件改动做完时留在各处的，按折叠后的路径 */
  private readonly left = new PathTree<Left>();

  /** ours：记着的各处只由这份记录里的改动动（回滚），别的动了的是主人后来改的。一轮里命令也动，动了的算这一轮的 */
  constructor(private readonly ours = false) {}

  /** 一件做完再做下一件：各处在哪，边看边改 */
  private inTurn<T>(run: () => Promise<T>): Promise<T> {
    const done = this.last.then(() => {
      this.looks = new Map();
      return run();
    });
    this.last = done.catch(() => {});
    return done;
  }

  private reader(path: string): MutationReader {
    let found: typeof this.latest;
    for (let at = folded(path), was = ''; at !== was; was = at, at = dirname(at)) {
      const each = this.readers.get(at);
      if (each && !(found && found.nth > each.nth)) found = each;
    }
    return (found ?? this.latest!).files;
  }

  /** 记在 dir 里面的 */
  private within(dir: Spot | undefined): PathTree<Spot> {
    return dir ? dir.inside : this.root;
  }

  /** spot 改记在 dir 里的 rest */
  private put(spot: Spot, { dir, rest }: Place): Spot {
    this.within(spot.dir).delete(folded(spot.rest), spot);
    if (!spot.dropped) this.within(dir).add(folded(rest), spot);
    if (spot.item.created && spot.item.kind === 'directory') this.made.add(folded(basename(rest)));
    return Object.assign(spot, { dir, rest });
  }

  /** spot 改成靠 disk 认，没有 disk 的不靠磁盘认 */
  private track(spot: Spot, disk: LocalItem | undefined): void {
    const was = spot.disk?.id;
    const same = was === undefined ? undefined : this.tracked.get(was);
    // 空了的不留：place 按还有没有靠磁盘认的，决定看不看各级上级
    if (same?.delete(spot) && same.size === 0) this.tracked.delete(was!);
    spot.disk = disk;
    if (disk && !spot.dropped) this.tracked.set(disk.id, (this.tracked.get(disk.id) ?? new Set()).add(spot));
  }

  /** 一趟里一处只看一次 */
  private look(path: string): Promise<LocalItem | undefined> {
    let seen = this.looks.get(path);
    if (!seen) {
      seen = look(this.reader(path), path);
      this.looks.set(path, seen);
    }
    return seen;
  }

  /** 看不了的当没有 */
  private glance(path: string): Promise<LocalItem | undefined> {
    return this.look(path).catch(() => undefined);
  }

  /** path 在盘上此刻的写法 */
  private onDisk(path: string): Promise<string> {
    return onDisk(path, at => this.look(at));
  }

  /** before 里折叠后与 path 相同的各种写法 */
  private spelled(path: string) {
    const key = folded(path);
    const same = this.before.get(key) ?? new Map<string, boolean>();
    this.before.set(key, same);
    return same;
  }

  /**
   * 记下经视图对 path 做的一次改动，做之前调（toPath 是移动到的），原内容经 files 读，backUp 备份 path 那里的文件、交回写进那一条的。
   * 有先后关系的改动一件做完再记下一件。交回的函数报这次改动怎样了，收尾等它。keep 为真时 path 那里现在的文件一定交给 backUp，这一轮
   * 备份过它的也一样：回滚照旧用最早的，这一份给列旧版本用
   */
  record(
    files: MutationReader,
    path: string,
    op: 'write' | 'delete' | 'rename' | 'mkdir' | 'rmdir',
    toPath: string | undefined,
    backUp: (there: LocalItem) => Promise<Partial<Item>>,
    keep = false,
  ): Promise<NonNullable<Awaited<ReturnType<MutationRecorder>>>> {
    return this.inTurn(async () => {
      const { spot, change, withdraw } = await this.note(files, path, op, toPath, backUp, keep);
      let settled!: () => void;
      const done = new Promise<void>(resolve => {
        settled = resolve;
      });
      this.doing.add(done);
      return async (outcome, renewed = []) => {
        if (outcome !== 'done') withdraw(outcome === 'partial');
        this.renew(renewed);
        if (outcome === 'done') {
          if (change && renewed.length > 0)
            change.renewed = Object.fromEntries(renewed.map(({ was, now }) => [was.id, now.id]));
          if (this.ours) void this.inTurn(() => this.keep(files, path, op, toPath));
          if (spot?.item.kind === 'file' && (op === 'write' || op === 'rename')) {
            const { item, left } = spot;
            spot.left = await look(files, toPath ?? path).catch(() => undefined);
            if (op === 'write') item.foreign = undefined;
            // 移动只换路径：与上一次留下的不同，是命令在那之后改的
            else if (left && !isSame(left, spot.left)) item.foreign = true;
          }
        }
        this.doing.delete(done);
        settled();
      };
    });
  }

  /** 移动时另写了一份换上的（没移成、放回了原处的也是），靠编号认的跟着换成新的。原来的编号对不上的、比记下时新的（见 {@link known}），是命令先前换掉、挪走了它；经视图留下的另比大小与时间，换得出来 */
  private renew(renewed: readonly RenewedFile[]): void {
    if (renewed.length === 0) return;
    const swaps = new Map(renewed.map(each => [each.now.path, each]));
    for (const spot of this.spots) {
      const swap = swaps.get(pathOf(spot));
      if (!swap) continue;
      if (spot.disk?.id === swap.was.id && swap.was.birthtime <= spot.disk.birthtime) this.track(spot, swap.now);
      if (spot.left) spot.left = { ...spot.left, id: swap.now.id };
    }
  }

  /** 一件改动做完了：记下留在那里的，移动的连里面的各处一起换到新的路径上 */
  private async keep(files: MutationReader, path: string, op: string, to = path): Promise<void> {
    const now = op === 'delete' || op === 'rmdir' ? undefined : await look(files, to).catch(() => undefined);
    const inside = (dir: string) => this.left.under(folded(dir)).filter(each => isInside(dir, each.path));
    const drop = (each: Left) => this.left.delete(folded(each.path), each);
    const put = (one: Left) => {
      for (const each of this.left.at(folded(one.path))) if (each.path === one.path) drop(each);
      this.left.add(folded(one.path), one);
    };
    if (path !== to) {
      // 换了写法的上级里删掉、移走过的，也不再作数
      for (const each of this.left.under(folded(to))) if (isInside(to, await this.onDisk(each.path))) drop(each);
      for (const each of inside(path)) {
        drop(each);
        put({ path: to + each.path.slice(path.length), now: each.now });
      }
      put({ path });
    }
    put({ path: to, now });
  }

  /** path 那里此刻的是做完时留在那里的，或没有动过那里 */
  private async asLeft(path: string): Promise<boolean> {
    const now = await this.look(path);
    const at = now?.path ?? path;
    const here = this.left.at(folded(at));
    const own = here.find(each => each.path === at);
    if (own) return isSame(own.now, now);
    if (!now) return true;
    for (const each of here) if ((await this.onDisk(each.path)) === at) return false;
    // 装着它的删掉、移走了，那里也就没有：看盘上装着它的里面最近的一级，换过写法的几条里后记的
    let outer: Left | undefined;
    for (const each of this.left.over(folded(at))) if (isInside(await this.onDisk(each.path), at)) outer = each;
    return !outer || outer.now !== undefined;
  }

  /** 做 {@link record} 的记下，交回动的是哪一样、列进 files 的那一项，与撤回这次记录的函数，partial 是只动了一部分 */
  private async note(
    files: MutationReader,
    path: string,
    op: 'write' | 'delete' | 'rename' | 'mkdir' | 'rmdir',
    toPath: string | undefined,
    backUp: (there: LocalItem) => Promise<Partial<Item>>,
    keep: boolean,
  ): Promise<{ spot?: Spot; change?: FileChange; withdraw(partial: boolean): void }> {
    // 移进自己里面的做不成
    if (toPath !== undefined && isInside(path, toPath)) return { withdraw() {} };
    this.latest = { files, nth: (this.latest?.nth ?? 0) + 1 };
    for (const at of toPath === undefined ? [path] : [path, toPath]) this.readers.set(folded(at), this.latest);
    const from = await this.see(path);
    const { now: there } = from;
    const home = await this.homeOf(from);
    const to = toPath === undefined ? undefined : await this.place(toPath);
    const target = to && (await this.homeOf(to));
    // 要建的目录，别的一件正要建它的，还没有也算在那里
    let spot = await this.holder(from, there ? kindOf(there) : op === 'mkdir' ? 'directory' : undefined, from.known);
    // 移到的地方此刻至多有存储放的占位，记着在那里的早不在了。只改大小写的，那里就是它自己
    if (to) await this.holder(to, undefined, spot);
    const stored = keep && there ? await backUp(there) : undefined;
    /** 列进 files 的一项，fresh 是这一次新存下的备份 */
    const changeOf = ({ created, blob }: Item, fresh: string | undefined): FileChange => {
      const action = op === 'write' && !there ? 'write-new' : op;
      const change: FileChange = { at: stamp(), path, action, toPath, created, blob };
      if (!there || fresh === undefined) return change;
      const { id, size, mode, mtime } = there;
      return { ...change, saved: { id, size, mode, mtime, blob: fresh } };
    };
    // 记过它原样的，再写不另记：只备份最早的原内容
    if (spot && (op === 'write' || op === 'mkdir') && (spot.item.created || spot.item.blob !== undefined)) {
      if (!stored) return { spot, withdraw() {} };
      const change = changeOf(spot.item, stored.blob);
      this.files.push(change);
      return { spot, withdraw: () => this.files.splice(this.files.indexOf(change), 1) };
    }

    const known = spot !== undefined;
    spot ??= {
      dir: from.dir,
      rest: from.rest,
      item: there
        ? { kind: kindOf(there), home, at: path, mode: there.mode }
        : { kind: op === 'mkdir' ? 'directory' : 'file', created: true, at: path },
      inside: new PathTree(),
    };
    const { item } = spot;
    const saved = there && !item.created && item.blob === undefined && !item.skipped;
    const added = saved ? await this.save(item, there, op, stored ? async () => stored : backUp) : {};
    const lost = op === 'delete' ? await this.inside(path, from, spot) : [];

    const undo: Array<() => void> = [];
    const set = <T extends object>(each: T, to: Partial<T>) => {
      const was = Object.fromEntries(Object.keys(to).map(key => [key, each[key as keyof T]]));
      Object.assign(each, to);
      undo.push(() => Object.assign(each, was));
    };
    const put = (each: Spot, to: Place) => {
      const { dir, rest } = each;
      this.put(each, to);
      undo.push(() => this.put(each, { dir, rest }));
    };
    const track = (each: Spot, to: LocalItem | undefined) => {
      const { disk } = each;
      this.track(each, to);
      undo.push(() => this.track(each, disk));
    };
    const push = <T>(list: T[], one: T) => {
      list.push(one);
      undo.push(() => list.splice(list.indexOf(one), 1));
    };
    const touch = (at: string | undefined) => {
      if (at === undefined) return;
      const same = this.spelled(at);
      const old = same.get(at);
      same.set(at, true);
      undo.push(() => (old === undefined ? same.delete(at) : same.set(at, old)));
      for (let dir = dirname(at); !this.spelled(dir).has(dir); dir = dirname(dir)) this.spelled(dir).set(dir, false);
    };

    if (!known) {
      // 先记下的在这个目录里的，以后跟着它走
      if (there?.isDirectory)
        for (const each of this.within(from.dir).under(folded(from.rest))) {
          const rest = await this.under(each, from);
          if (rest) put(each, { dir: spot, rest });
        }
      push(this.items, item);
      push(this.spots, spot);
      this.put(spot, from);
      undo.push(() => {
        spot.dropped = true;
        this.put(spot, spot);
      });
      touch(home);
    }
    set(item, added);
    // 写过的换了一份，删掉的空目录没了，有备份的与新建的不用认，都不记
    const unsure = op !== 'write' && op !== 'rmdir' && item.blob === undefined && !item.created;
    track(spot, unsure ? there : undefined);
    const change = changeOf(item, stored?.blob ?? added.blob);
    push(this.files, change);
    if (to) {
      put(spot, to);
      touch(target);
    }
    const kept = lost.map(each => ({ each, disk: each.disk, skipped: each.item.skipped }));
    for (const each of lost) set(each.item, { gone: true, skipped: unsaved(each.item) });
    if (op === 'rmdir') set(item, { gone: true });
    for (const each of lost) track(each, undefined);

    const withdraw = (partial: boolean) => {
      if (!partial) while (undo.length > 0) undo.pop()!();
      // 剩下的还在，回合结束时再看哪些没了
      else
        for (const { each, disk, skipped } of kept) {
          const { item } = each;
          Object.assign(item, { gone: undefined, skipped: skipped ?? (item.skipped && t('movedThenChanged')) });
          this.track(each, disk);
        }
    };
    return { spot, change, withdraw };
  }

  /** 第一次动一样原有的、命令放的之前，记下它的原样 */
  private async save(
    item: Item,
    there: LocalItem,
    op: string,
    backUp: (there: LocalItem) => Promise<Partial<Item>>,
  ): Promise<Partial<Item>> {
    if (item.size !== undefined && altered(item, there)) return { skipped: t('movedThenChanged') };
    if (item.kind === 'file') return backUp(there);
    if (op !== 'delete') return {};
    return { skipped: item.kind === 'directory' ? t('notSnapshotDirectory') : t('notSnapshotSymlink') };
  }

  /** 命令把它弄没了。命令放的命令又拿走，没有要写回的 */
  private lose(spot: Spot): void {
    const { item } = spot;
    const { home, created, blob } = item;
    Object.assign(item, {
      gone: true,
      skipped: unsaved(item),
      blob: home === undefined && !created ? undefined : blob,
    });
  }

  /** spot 在 place 里面的哪里，就在那里的是空串，不在的没有 */
  private async under(spot: Spot, { dir, rest }: Place): Promise<string | undefined> {
    if (spot.dir !== dir) return undefined;
    if (isInside(rest, spot.rest)) return spot.rest.slice(rest.length + 1);
    if (!isInside(folded(rest), folded(spot.rest))) return undefined;
    // 写法不同的，磁盘上是不是同一处
    const names = spot.rest.split(sep);
    const head = names.splice(0, rest.split(sep).length).join(sep);
    const [mine, its] = await Promise.all([head, rest].map(each => this.glance(pathOf({ dir, rest: each }))));
    return mine && mine.path === its?.path ? names.join(sep) : undefined;
  }

  /**
   * 在 place 的 now 是哪一样没有备份的：编号对得上，又不比记下时新（删掉之后用上同一个编号的，建得比它晚）。命令挪来的，改记在这里。
   * 有几个名字的文件，分不清那里是它还是它的另一个名字，只在记着的地方认，那里不是它了的在原处也认。目录不在它自己里面：上级里已经认出
   * 它的，是命令在两次看之间挪过，这里先不认
   */
  private async known(now: LocalItem, { dir, rest }: Place): Promise<Spot | undefined> {
    const same = [...(this.tracked.get(now.id) ?? [])].filter(
      ({ item, disk }) => item.kind === kindOf(now) && now.birthtime <= disk!.birthtime,
    );
    const here = same.find(each => each.dir === dir && each.rest === rest);
    if (here) return here;
    for (const spot of same) {
      if (holds(spot, dir)) continue;
      const { item, disk } = spot;
      if (item.kind !== 'directory' && Math.max(disk!.nlink, now.nlink) > 1) {
        const there = await this.glance(pathOf(spot));
        if (there?.path !== now.path && (there?.id === now.id || item.home !== now.path)) continue;
      }
      return this.put(spot, { dir, rest });
    }
    return undefined;
  }

  /** path 在哪。上级里有命令挪来的，改记在那里 */
  private async place(path: string): Promise<Place> {
    const dirs: string[] = [];
    // 没有靠磁盘认的时，只看与新建过的目录同名的
    for (let at = dirname(path); at !== dirname(at); at = dirname(at))
      if (this.tracked.size > 0 || this.made.has(folded(basename(at)))) dirs.unshift(at);
    const levels = dirs.map(at => this.glance(at));

    let place: Place = { rest: path };
    for (const [n, at] of dirs.entries()) {
      const now = await levels[n];
      if (!now) continue;
      const here = { dir: place.dir, rest: place.rest.slice(0, at.length - path.length) };
      let dir = await this.known(now, here);
      for (const each of this.within(here.dir).at(folded(here.rest))) {
        const { created, kind, gone } = each.item;
        if (!dir && created && kind === 'directory' && !gone && (await this.under(each, here)) === '') dir = each;
      }
      if (dir) place = { dir, rest: path.slice(at.length + 1) };
    }
    return place;
  }

  /** 看一眼 path，看不了时抛出 */
  private async see(path: string): Promise<Sight> {
    const { dir, rest } = await this.place(path);
    const now = await this.look(path);
    if (!now) return { dir, rest };
    const here = { dir, rest: join(dirname(rest), basename(now.path)) };
    return { ...here, now, known: await this.known(now, here) };
  }

  /** 记着在 place 的那一样，那里此刻有的是 kind，known 是认出来的。认路径的，那里没有了、换成了别的种类或另一样，就是没了 */
  private async holder(place: Place, kind: Kind | undefined, known: Spot | undefined): Promise<Spot | undefined> {
    let found = known;
    for (const spot of this.within(place.dir).at(folded(place.rest))) {
      if (spot === known || spot.disk || spot.item.gone || (await this.under(spot, place)) !== '') continue;
      if (!known && spot.item.kind === kind) found = this.put(spot, place);
      else this.lose(spot);
    }
    return found;
  }

  /** spot 此刻还是不是 sight 看到的那一样 */
  private isHere(spot: Spot, { dir, rest, now, known }: Sight): boolean {
    if (spot.disk) return known === spot;
    // 命令可能把装着它的目录套进了同名的一层：同一个目录里，还要是同一处
    return now !== undefined && !known && dir === spot.dir && folded(rest) === folded(spot.rest);
  }

  /** 记着的里面，此刻在 path（在 place）与它下面的，spot 是 path 那里的 */
  private async inside(path: string, place: Place, spot: Spot): Promise<Spot[]> {
    const near = this.within(place.dir).under(folded(place.rest));
    // 目录里的连同里面的目录里的：边走边往后接
    for (const { inside } of near) for (const each of inside.under('')) near.push(each);
    const spots = [spot];
    for (const each of near) {
      const at = pathOf(each);
      if (each === spot || each.item.gone || !isInside(path, at)) continue;
      const sight = await this.see(at).catch(() => undefined);
      if (sight && this.isHere(each, sight)) spots.push(each);
    }
    return spots;
  }

  /** place 那里没记过的一样，这一轮之前在哪。原来在那里的已经动过、原来那里空着的、在新建的目录里的，是命令放的，没有之前 */
  private async homeOf({ dir, rest }: Place): Promise<string | undefined> {
    const top = dir ? pathOf(dir) : parse(rest).root;
    let at = top;
    let home = dir ? dir.item.home : top;
    const depth = (home ?? top).split(sep).filter((name, n) => name || !n).length;
    for (const name of (dir ? rest : rest.slice(top.length)).split(sep)) {
      if (home === undefined) return undefined;
      at = join(at, name);
      home = join(home, name);
      for (const [was, touched] of this.before.get(folded(home)) ?? []) {
        // 写法不同的，磁盘上是不是同一处：上级就是两个目录的不是
        if (was !== home) {
          if (dirname(was) !== dirname(home)) continue;
          if ((await this.look(join(top, ...was.split(sep).slice(depth))))?.path !== at) continue;
        }
        if (touched) return undefined;
        // 没动过的，命令至多改了它的写法
        home = was;
      }
    }
    return home;
  }

  /** 收尾看一趟，交回哪些不在了。有不在记着的地方的，在记着的各样东西现在的与要回到的路径上找没有备份的，找着的改记在那里 */
  private async survey(): Promise<Spot[]> {
    this.looks = new Map();
    // 边看边改，先前记着的也要找
    const paths = new Set(this.spots.map(pathOf));
    // 一起看，不一个等一个
    await Promise.all([...paths].map(path => this.glance(path)));
    let left = this.spots.filter(({ item }) => !item.gone);
    // 装着它的目录可能后来才找着：再看一遍，到没有新找着的为止
    for (let was = Infinity; ; ) {
      const away: Spot[] = [];
      for (const spot of left) {
        // 看不了的，不算不在
        const sight = await this.see(pathOf(spot)).catch(() => undefined);
        if (!sight) continue;
        if (this.isHere(spot, sight)) this.put(spot, sight);
        else away.push(spot);
      }
      for (const spot of this.spots) spot.item.at = pathOf(spot);
      if (away.length === 0 || away.length >= was) return away;
      was = away.length;
      left = away;
      const spread = homesOf(this.items);
      for (const { home } of this.items) if (home !== undefined) for (const path of spread(home)) paths.add(path);
      for (const path of paths) await this.see(path).catch(() => undefined);
    }
  }

  /**
   * 收尾：等记下了的改动都做完，看每样东西此刻还在不在记着的地方，交回看之前的时刻与回滚要动的各处的样子。读不出的交给 unreadable，
   * 样子里没有它；ours 的，做完之后又有别的动过、弄没的，样子里也没有：回滚时都按改过处理。已经在原处、没有备份的不比样子，记下原因
   */
  settle(unreadable: (path: string, err: unknown) => void): Promise<{ settledAt: number; after: PathStates }> {
    return this.inTurn(async () => {
      await Promise.all(this.doing);
      const settledAt = Date.now();
      const taken = new Map<string, { now: LocalItem | undefined; state: PathState }>();
      /** path 这一趟看到的样子，上一趟看到的就是它的不再读 */
      const take = async (path: string): Promise<PathState> => {
        const now = await this.look(path);
        let one = taken.get(path);
        if (!one || !isSame(one.now, now)) {
          one = { now, state: await stateOf(this.reader(path), path, now) };
          taken.set(path, one);
        }
        return one.state;
      };
      let away = await this.survey();
      for (let round = 1; round < MOST_ROUNDS; round++) {
        const seen = this.looks;
        // 读内容要时间，读完再看一趟
        for (const path of placesOf(this.items)) await take(path).catch(() => {});
        away = await this.survey();
        if (await this.agrees(seen)) break;
      }
      const lose = (spot: Spot) => {
        if (!this.ours) this.lose(spot);
      };
      away.forEach(lose);
      for (const spot of this.spots) {
        const { item, left } = spot;
        const { home, at, gone, kind, blob, size } = item;
        const there = left && !gone && (await this.glance(at));
        if (there && !isSame(left, there)) item.foreign = true;
        if (gone || home === undefined || item.skipped) continue;
        try {
          const now = await this.look(at);
          // 到最后一趟还在变的
          if (!now) lose(spot);
          else if ((size !== undefined || kind === 'directory') && altered(item, now))
            item.skipped = t('movedThenChanged');
        } catch (err) {
          // 别的下面还要看，看不了的那时交出去
          if (at !== home || blob !== undefined) continue;
          unreadable(at, err);
          item.skipped = t('notSeen');
        }
      }
      const after: PathStates = {};
      for (const path of placesOf(this.items)) {
        try {
          if (await this.asLeft(path)) after[path] = await take(path);
        } catch (err) {
          unreadable(path, err);
        }
      }
      return { settledAt, after };
    });
  }

  /** 这一趟看到的，与 seen 那一趟看到的一样 */
  private async agrees(seen: Looks): Promise<boolean> {
    const quiet = (each?: Promise<LocalItem | undefined>) => each?.catch(() => undefined);
    for (const [path, now] of this.looks) if (!isSame(await quiet(seen.get(path)), await quiet(now))) return false;
    return true;
  }
}
