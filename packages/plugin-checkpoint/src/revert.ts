// ════════════════════════════════════════════════════════════
// 撤掉一份改动记录：删掉经视图新建的，让原有的每样东西回到这份记录之前的路径，有备份的内容写回，新建的目录空了就删。只看每样东西
// 现在在哪、原来在哪，不重走当中的步子。
//
// 上级先回去：下级的路径在它下面。原处被另一样原有的占着，或连原处一起被装着的，那一样先回去；那一样的原处也还等着空出来的（互换过
// 名字的）先挪开。
//
// 不分大小写的盘上，一处有几种写法。各样现在的路径与改过的各处都按盘上此刻的写法记，找谁占着哪里、哪里改过也按它找：盘上是同一处的，
// 写法才一样。
// ════════════════════════════════════════════════════════════

import { basename, dirname, join } from 'node:path';
import type { RollbackResult } from '@aalis/api-checkpoint';
import { stagedName } from '@aalis/api-reach';
import type { LocalFiles, LocalItem } from '@aalis/api-storage';
import { sameText, TextError, textOf } from '@aalis/schema-i18n';
import { type FileChange, type Item, isEmptied, type PathStates, placesOf, stamp } from './ledger.js';
import { isInside, isSame, kindOf, look, onDisk, stateOf, unchanged } from './path-state.js';
import { PathTree } from './path-tree.js';
import { t } from './texts.js';

/** 一份收尾了的改动记录 */
export interface Recorded {
  items: Item[];
  /** 收尾时回滚要动的各处的样子 */
  after: PathStates;
}

/** 那里之后有了别的，不盖掉：同之后又被改过的一样，再撤一次也不动 */
class Taken extends TextError {}

/** 撤掉一份记录（{@link revert}）之后 */
interface Reverted {
  /**
   * 一时做不成的（写不了、看不了）那几样，与因它们没做成的，照此刻在哪、什么样子记，之后可以再撤一次。没有一时做不成的就没有：之后又被改过
   * 的、那里有了别的、备份不在了的，再撤一次也一样
   */
  rest?: Recorded;
  /** 用完了的备份：写回了的（那里本来就是它的也算）与已经不在了的 */
  used: Set<string>;
  /** 移了哪几样，按先后 */
  moved: FileChange[];
}

/** 原有的一样 */
type Original = Item & { home: string };
const isOriginal = (item: Item): item is Original => item.home !== undefined;

/**
 * 经 view 撤掉 recorded 记下的改动，结果记进 result。先逐个比要动的路径与 after 记下的样子：之后又被改过的进 conflicts，比不了的原因
 * 进 errors，它们与放着它们的目录都不动，因此没回去的，原因进 errors。撤要一阵：动到每一处之前再看一眼，比过之后又被改过的同样不动。
 * backups 读一份备份，不在了的交回 undefined；max 是备份的大小上限：超过它的盖掉就没有了。
 *
 * again 是没做成的还会再撤一次：上级目录因此没移回去的，要回到它里面的也留到那时，替它另建一个，它就再也回不去了。不会再撤的，另建一个写
 * 回去
 */
export async function revert(
  { items: recorded, after }: Recorded,
  view: LocalFiles,
  backups: { read: (blob: string) => Promise<Buffer | undefined>; max: number },
  { restored, deleted, errors, conflicts }: RollbackResult,
  again: boolean,
): Promise<Reverted> {
  const looks = new Map<string, Promise<LocalItem | undefined>>();
  /** 动手之前看的，一处只看一次 */
  const glance = (path: string) => {
    const seen = looks.get(path) ?? look(view, path);
    looks.set(path, seen);
    return seen;
  };

  // 边撤边改它们现在的路径
  const items = await Promise.all(recorded.map(async item => ({ ...item, at: await onDisk(item.at, glance) })));
  const originals = items.filter(isOriginal);
  /** 没有备份、这一轮结束时就在原处的：没有要撤的，之后有人改了它的名字、换掉了它都不动 */
  const settled = new Set(
    items.filter((_, i) => recorded[i].home === recorded[i].at && recorded[i].blob === undefined),
  );
  /** 按现在的路径与按原处找 */
  const places = new PathTree<Item>();
  const homes = new PathTree<Original>();
  for (const item of items) places.add(item.at, item);
  for (const item of originals) homes.add(item.home, item);
  for (const { home, at, skipped } of recorded) if (skipped) errors.push({ path: home ?? at, reason: skipped });

  /** path 上没做成的一步，报它的原因；同一处同一个原因报过了的不再报 */
  const report = (path: string, err: unknown) => {
    const reason = textOf(err);
    if (!errors.some(error => error.path === path && sameText(error.reason, reason))) errors.push({ path, reason });
  };
  const used: Reverted['used'] = new Set();
  const moved: Reverted['moved'] = [];
  /** 读一份备份，写在 path 用。不在了的报出来：再撤一次也回不来，不算没做成 */
  const backup = async (path: string, blob: string) => {
    const content = await backups.read(blob);
    if (!content) {
      used.add(blob);
      report(path, new TextError(t('backupGone')));
    }
    return content;
  };
  /** 有一步没做成的 */
  const failed = new Set<Item>();
  /** 其中有一时做不成的 */
  let retry = false;
  const fail = (item: Item, err: unknown) => {
    failed.add(item);
    if (!(err instanceof Taken)) retry = true;
  };
  /** 收拾 item 现在在的那里的一步，做不成的报在那里 */
  const attempt = async (item: Item, step: () => Promise<unknown>) => {
    const { at } = item;
    try {
      await step();
    } catch (err) {
      fail(item, err);
      report(at, err);
    }
  };
  /** 这次动过的各处，与它们的下面 */
  const touched = new PathTree<string>();
  const touch = (path: string) => touched.add(path, path);

  /** 在 from 的一样移到了 to，放在它下面的跟着走 */
  const relocate = (from: string, to: string) => {
    for (const path of [from, to]) touch(path);
    for (const each of places.under(from)) {
      // 在 from 没了的，不是随后占着那里的这一样
      if (each.gone && each.at === from) continue;
      places.delete(each.at, each);
      each.at = to + each.at.slice(from.length);
      places.add(each.at, each);
    }
  };

  const done = new Set<Item>();
  /** 之后又被改过的、比不了的。记下时的写法也记：那里没了、装着它的又删掉了的，盘上问不出是哪种写法 */
  const changed = new PathTree<string>();
  const hold = (path: string, spot: string) => {
    for (const at of [path, spot]) changed.add(at, at);
  };
  /** 之后有人改过权限位的，按种类与路径 */
  const modes = new Map<string, number>();
  /** 比过的各处在盘上的写法 */
  const spots = new Map<string, string>();
  /** 删掉的空目录，之后有人在那里建了一个的，与那一个的编号 */
  const rebuilt = new Map<Item, string>();
  for (const path of placesOf(recorded)) {
    const spot = await onDisk(path, glance);
    spots.set(path, spot);
    // 换一种写法报过了
    const listed = changed.at(spot).length > 0;
    try {
      const now = await glance(path);
      const end = after[path];
      const emptied = homes.at(path).find(isEmptied);
      if (emptied && now?.isDirectory && end?.kind === 'absent') rebuilt.set(emptied, now.id);
      else if (await unchanged(view, path, now, end)) {
        if (now && 'mode' in end && now.mode !== end.mode) modes.set(`${end.kind} ${spot}`, now.mode);
      } else {
        if (!listed) conflicts.push(path);
        hold(path, spot);
      }
    } catch (err) {
      if (!listed) errors.push({ path, reason: textOf(err) });
      hold(path, spot);
      for (const [i, item] of items.entries())
        if (recorded[i].at === path || recorded[i].home === path) fail(item, err);
    }
  }
  // 之后没了的：记着的那里不再算它占着，没有备份的回不来
  for (const item of items) {
    if (item.gone || (await glance(item.at).catch(() => true))) continue;
    item.gone = true;
    if (item.blob === undefined) done.add(item);
  }
  /** 比的时候在各处看到的，按编号，也按大小、修改时间与权限位：移到不批就写不了的位置的文件另写了一份，编号是新的 */
  const compared = new Map<string, LocalItem>();
  const looksOf = ({ size, mtime, mode }: LocalItem) => `${size} ${mtime} ${mode}`;
  for (const seen of looks.values()) {
    const now = await seen.catch(() => undefined);
    if (now) compared.set(now.id, now).set(looksOf(now), now);
  }
  /** 要动 path 了，那里此刻有的是 now：比过之后又被改过、换掉、弄没了的，列进改过的 */
  const late = (path: string, now: LocalItem | undefined): boolean => {
    const seen = now && (compared.get(now.id) ?? compared.get(looksOf(now)));
    if (now && seen && isSame({ ...seen, id: now.id }, now)) return false;
    conflicts.push(path);
    hold(path, now?.path ?? path);
    return true;
  };
  /** spot（盘上的写法）或它里面有之后改过的 */
  const held = (spot: string) => changed.under(spot).length > 0;
  /** 写回、建回来时的权限位：它现在在的那里、它的原处，之后有人改过的照后来的；那里此刻是另一样原有的不照 */
  const modeOf = new Map(
    items.map(item => {
      const { kind, home, at, gone, mode } = item;
      const spot = home === undefined ? undefined : (spots.get(home) ?? home);
      const taken = spot !== undefined && places.at(spot).some(each => each !== item && !each.gone && isOriginal(each));
      const later = (path: string | undefined) => modes.get(`${kind} ${path}`);
      return [item, later(gone ? undefined : at) ?? later(taken ? undefined : spot) ?? mode];
    }),
  );

  /** path 删掉了：记在那里的都没了，之后在那里的是另一样 */
  const vacate = (path: string) => {
    touch(path);
    for (const each of places.at(path)) each.gone = true;
  };
  /** 空目录删掉，交回删没删掉；不在了、不是目录、里面还有东西的不动 */
  const dropEmpty = async (path: string): Promise<boolean> => {
    try {
      await view.rmdir(path);
      vacate(path);
      return true;
    } catch (err) {
      const { code } = err as { code?: string };
      if (code === 'ENOENT' || code === 'ENOTDIR' || code === 'ENOTEMPTY') return false;
      throw err;
    }
  };
  /** 命令换过、改过它，又大得备份不了：盖掉、删掉就没有了 */
  const irreplaceable = ({ foreign }: Item, now: LocalItem) =>
    foreign === true && kindOf(now) === 'file' && now.size > backups.max;
  /** 撤掉 item 现在在的那里的。命令把文件换成了目录的，空了才删：里面的不是经视图放的 */
  const drop = async (item: Item) => {
    const there = await look(view, item.at);
    if (!there || late(item.at, there)) return;
    if (there.isDirectory) await dropEmpty(there.path);
    else {
      if (irreplaceable(item, there)) throw new Taken(t('foreignLarge'));
      await view.delete(there.path);
      vacate(there.path);
      deleted.push(there.path);
    }
  };
  /** 新建的目录空了就删，里层先删。给了 within 的只收它里面的，为了让出那里：这时收不掉的不报，末了再收一遍 */
  const dropDirs = async (within?: string) => {
    const inside = within === undefined ? items : places.under(within);
    const dirs = inside.filter(({ kind, created, gone }) => kind === 'directory' && created && !gone);
    for (const dir of dirs.sort((a, b) => b.at.length - a.at.length)) {
      if (within === undefined) await attempt(dir, () => dropEmpty(dir.at));
      else await dropEmpty(dir.at).catch(() => false);
    }
  };
  /** 建 dir 与它还不在的上级，原来有的照原来的权限位 */
  const build = async (dir: string): Promise<void> => {
    const there = await look(view, dir);
    if (there?.isDirectory) return;
    if (there) throw new Taken(there.link === undefined ? t('originTaken') : t('behindLink'));
    const away = homes.at(dir).find(each => !each.gone);
    if (again && away && places.under(away.at).some(each => failed.has(each)))
      throw new Taken(t('parentAway', { at: away.at }));
    if (dirname(dir) !== dir) await build(dirname(dir));
    touch(dir);
    await view.mkdir(dir, { mode: homes.at(dir).find(({ kind }) => kind === 'directory')?.mode });
    // 只为放里面的才建：末了空着就同新建的一样删
    const made: Item = { kind: 'directory', created: true, at: dir };
    items.push(made);
    places.add(dir, made);
  };
  const move = async (from: string, to: string) => {
    const { to: toPath } = await view.move(from, to);
    moved.push({ at: stamp(), path: from, action: 'rename', toPath });
    relocate(from, toPath);
  };

  /** 正在送回去的，与已经回去了的 */
  const doing = new Set<Original>();
  const back = new Set<Original>();
  /** 给别的让过路的，与它们原来停在哪 */
  const parked = new Map<Original, string>();
  /** item 从 place 让开：先回去；它的原处就是等着空出来的，或在那下面的，先挪开。之后有人改过的不动 */
  const leave = async (item: Original, place: string): Promise<void> => {
    const waits = [...doing].some(({ home }) => isInside(home, item.home));
    if (!waits || held(item.at) || late(item.at, await look(view, item.at))) return goHome(item);
    parked.set(item, item.at);
    const outer = isInside(item.at, place) ? item.at : place;
    await move(item.at, join(dirname(outer), stagedName()));
  };
  /**
   * 让出 item 的原处，盘上的写法是 place：占着它的、连它一起装着的原有的让开，新建的目录搬空删掉，命令放的删掉（有得备份的：不超过上限的
   * 文件与空目录）。让不出的抛错；那里的是比过之后才有、才改的，不动它，交回 false
   */
  const free = async (item: Original, place: string): Promise<boolean> => {
    const near = () => [...places.over(place), ...places.under(place)].filter(isOriginal);
    const inWay = (each: Original) =>
      !each.gone && !back.has(each) && (isInside(place, each.at) || isInside(each.at, place));
    for (const each of near()) if (inWay(each)) await leave(each, place);
    await dropDirs(place);
    if (near().some(inWay)) throw new Taken(t('originTaken'));
    const there = await look(view, item.home);
    if (!there) return true;
    if (late(item.home, there)) return false;
    if (there.isDirectory) {
      if (await dropEmpty(there.path)) return true;
      // 删掉的空目录由后来的顶着，里面有命令放的：就用它
      if (isEmptied(item) && there.mode === modeOf.get(item)) {
        if (basename(there.path) !== basename(item.home)) await move(there.path, item.home);
        return true;
      }
    } else if (there.link === undefined && there.size <= backups.max) {
      await view.delete(there.path);
      vacate(there.path);
      return true;
    }
    throw new Taken(t('originTaken'));
  };
  /** path 写成 item 的备份，交回写没写；那里就是它的、之后有人改过的不写 */
  const write = async (path: string, item: Item, content: Buffer): Promise<boolean> => {
    const mode = modeOf.get(item);
    const now = await look(view, path);
    if (now && late(path, now)) return false;
    const like = now && kindOf(now) === 'file' && now.mode === mode && now.size === content.length;
    const same = like && content.equals((await view.readFile(path)) as Uint8Array);
    if (!same) {
      touch(path);
      await view.writeFile(path, content, { mode });
    }
    used.add(item.blob!);
    return !same;
  };
  /** 自己那里或原处里面有之后改过的，因此没回去的 */
  const stayed: Original[] = [];
  const giveBack = async (item: Original): Promise<void> => {
    const { kind, home, blob } = item;
    if (item.gone && blob === undefined && !isEmptied(item)) return;
    const place = await onDisk(home, at => look(view, at));
    // 装着原处的还要回去：先让开，不然在原处的又被带走
    for (const each of places.over(place).filter(isOriginal))
      if (!each.gone && isInside(each.at, place)) await leave(each, place);
    // 之后有人在原处建的：就用它
    if (rebuilt.has(item) && (await look(view, home))?.id === rebuilt.get(item)) return;
    const atHome = !item.gone && item.at === place;
    if (atHome && settled.has(item)) {
      back.add(item);
      return;
    }
    if (held(place) || held(home)) {
      stayed.push(item);
      // 不碍着要回到它下面的
      if (atHome) back.add(item);
      return;
    }
    const content = blob === undefined ? undefined : await backup(home, blob);
    if (blob !== undefined && !content) return;
    // 之后有人改过、换掉的，比不了的，那一份不动，删掉了的回不来：有备份的在原处另写一份
    const kept = !item.gone && held(item.at);
    let now = item.gone || kept ? undefined : await look(view, item.at);
    // 刚列进改过的，照改过的重来
    if (!item.gone && !kept && late(item.at, now)) return giveBack(item);
    if (now && content !== undefined && irreplaceable(item, now)) {
      const reason = new Taken(t('foreignLarge'));
      if (atHome) throw reason;
      // 那一份不动，在原处另写一份
      report(item.at, reason);
      now = undefined;
    }
    let comes = now !== undefined && kindOf(now) === kind;
    if (content === undefined && !comes && !item.gone) {
      if (kept) stayed.push(item);
      return;
    }
    // 命令把它换成了别的种类
    if (atHome && !comes) item.gone = true;
    const inPlace = atHome && basename(item.at) === basename(home);
    if (!atHome || !comes) {
      if (!(await free(item, place))) return;
      await build(dirname(home));
      if (comes && late(item.at, await look(view, item.at))) return giveBack(item);
      if (comes)
        await move(item.at, home).catch(err => {
          if (content === undefined) throw err;
          comes = false;
        });
      else if (content === undefined) await view.mkdir(home, { mode: modeOf.get(item) });
    } else if (!inPlace) await move(item.at, home);
    const written = content !== undefined && (await write(home, item, content));
    if (!inPlace || written) restored.push(home);
    if (kept) return;
    if (now && !comes && !item.gone) await attempt(item, () => drop(item));
    // 挪开的那一份没删掉（命令换成了装着东西的目录）：还要放回它原来停的地方
    if (!comes && !item.gone && parked.has(item)) return;
    back.add(item);
  };
  const goHome = async (item: Original): Promise<void> => {
    if (done.has(item)) return;
    done.add(item);
    doing.add(item);
    for (const each of homes.over(item.home)) await goHome(each);
    try {
      await giveBack(item);
    } catch (err) {
      fail(item, err);
      // 收尾时就看出回不到原样的已经报过
      if (!item.skipped) report(item.home, err);
    }
    doing.delete(item);
  };

  for (const item of items)
    if (item.created && item.kind === 'file' && !item.gone && !held(item.at)) await attempt(item, () => drop(item));
  for (const item of originals) await goHome(item);
  // 让了路却没能回去的，放回原来停的地方；那里也占着了的就留在挪到的地方
  for (const [item, from] of [...parked].reverse())
    if (!back.has(item)) await move(item.at, from).catch(() => errors.push({ path: item.at, reason: t('parked') }));
  // 命令放的：经视图改过的换回命令写的，经视图删掉的，那里空着才放回
  for (const item of items) {
    const { home, created, gone, blob } = item;
    if (home !== undefined || created || blob === undefined || held(item.at)) continue;
    await attempt(item, async () => {
      const there = await look(view, item.at);
      if (gone ? there : !there || kindOf(there) !== 'file' || late(item.at, there)) return;
      if (there && there.size > backups.max) throw new Taken(t('originTaken'));
      const content = await backup(item.at, blob);
      if (!content) return;
      await build(dirname(item.at));
      if (await write(item.at, item, content)) restored.push(item.at);
    });
  }
  await dropDirs();
  // 全撤完了才定得下没回去的各在哪。自己的原因已经报过、那里或原处自己就列进了改过的，不再报
  for (const item of stayed) {
    const { home, kind, gone, skipped } = item;
    const spot = await onDisk(home, at => look(view, at));
    const place = gone ? spot : item.at;
    const inPlace = place === spot && basename(place) === basename(home);
    if (skipped || [home, place].some(path => changed.at(path).length > 0)) continue;
    try {
      const there = await look(view, place);
      const back = there && kindOf(there) === kind && (!isEmptied(item) || there.mode === modeOf.get(item));
      if (back && inPlace) continue;
      if (back && !gone) throw new TextError(t('changedInside', { at: place }));
      throw new TextError(t('notWritten'));
    } catch (err) {
      errors.push({ path: home, reason: textOf(err) });
    }
  }
  if (!retry) return { used, moved };
  // 因为里面有它们而没移回的、空不了的新建目录也留着，下一次一起
  for (const item of stayed) failed.add(item);
  /** 已经在原处，放着它的却还没移走：下一次也留着，那时先让开，不然被带走 */
  const within = (item: Item) =>
    isOriginal(item) && back.has(item) && places.over(item.at).some(each => failed.has(each));
  const rest = items.filter(
    item => failed.has(item) || within(item) || (item.created && item.kind === 'directory' && !item.gone),
  );
  for (const { blob } of rest) if (blob !== undefined) used.delete(blob);
  const states: PathStates = {};
  for (const path of placesOf(rest)) {
    // 这次没动过的照原来记的比：之后又被改过的，下一次同样不动
    const ours = [path, spots.get(path) ?? path].some(at => touched.at(at).length > 0 || touched.over(at).length > 0);
    const now = () => look(view, path).then(there => stateOf(view, path, there));
    const state = ours ? await now().catch(() => undefined) : after[path];
    if (state) states[path] = state;
  }
  return { rest: { items: rest, after: states }, used, moved };
}
