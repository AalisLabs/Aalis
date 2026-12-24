// ════════════════════════════════════════════════════════════
// 一个路径的旧版本：把各份记录的改动按先后走到此刻，看每个文件、它的每一份内容在哪待过，列出在这个路径上待过的每一份，与现在这份文件
// 改名、搬家之前在别处的每一份。
//
// 只看记录，不看磁盘：命令改的名没有记录，跟不上。视图删掉、移走之后那里就空了，命令又放了什么，到视图再动到那里才看得到。
// ════════════════════════════════════════════════════════════

import { dirname, join, sep } from 'node:path';
import { foldPath, foldsCase } from '@aalis/api-reach';
import type { LocalFiles, LocalItem } from '@aalis/api-storage';
import { toSource } from '@aalis/schema-i18n';
import type { FileChange, Item, PathStates, Saved } from './ledger.js';
import { isInside, type PathState, unchanged } from './path-state.js';
import { PathTree } from './path-tree.js';

/** 一份改动记录：一轮的，或一次回滚的 */
export interface ChangeRecord {
  /** 版本号的前一段：回合 id，回滚的再接 /undo */
  id: string;
  sessionId: string;
  /** 备份所在的目录 */
  dir: string;
  /** 这一轮的消息在会话历史里的时间戳，收下的输入在前；回滚不是谁在对话里说的，没有 */
  messages: readonly number[];
  files: readonly FileChange[];
  items: readonly Item[];
  /** 收尾时看到的样子，还没收尾的是空的 */
  after: PathStates;
  /** 看 after 的样子之前的时刻；还没收尾的没有 */
  settledAt?: number;
}
/** 一次改动与记着它的那份记录 */
export interface Change extends FileChange {
  record: ChangeRecord;
}

/** 一份旧版本 */
export interface Backup {
  /** 版本号：备份在检查点里的位置 */
  id: string;
  /** 它当时所在的路径 */
  path: string;
  /** 存下它的那次改动的时刻，与那份记录：换掉了它，或给它改了名（moved） */
  at: number;
  record: ChangeRecord;
  saved: Saved;
  /** 改名、移动时存下的：内容没换，之后还在用 */
  moved: boolean;
}
/** 改动之前的那一份没有备份，none 写明为什么 */
interface Missing extends Omit<Backup, 'id' | 'saved' | 'moved'> {
  none: string;
}

/** 不分大小写的平台上，写得不同的算同一个路径 */
const key = (path: string) => (foldsCase(process.platform) ? foldPath(path) : path);

/** path 就是 from 或在它下面，from 移到了 to：path 移到了哪。按段数接，折叠前后长短不同的写法也对得上 */
const follow = (path: string, from: string, to: string) => join(to, ...path.split(sep).slice(from.split(sep).length));

/** 走到此刻的一个文件 */
interface Tracked {
  /** 在哪；删掉了的，是它最后在的那里，在那里又写的还算它 */
  path: string;
  gone?: boolean;
  /** 它这一份内容待过的各处（{@link key}）。写过、删掉之后是另一份 */
  content: Set<string>;
}

/** 一次改动新存下的那一份 */
const backupOf = ({ path, at, action, record, saved }: Change): Backup | undefined =>
  saved && { id: `${record.id}/${saved.blob}`, path, at, record, saved, moved: action === 'rename' };

/** 找不到的旧版本：写错的、别的文件的与清理掉的分不出来，回同一句 */
export const NO_VERSION = '这个文件没有这一份旧版本：写错了，或已经清理掉。用 file_versions 重新列';

/** 版本号是 id 的那一份，不分是哪个路径的；没有的抛错 */
export function backupBy(changes: readonly Change[], id: string): Backup {
  for (const change of changes) {
    const backup = backupOf(change);
    if (backup?.id === id) return backup;
  }
  throw new Error(NO_VERSION);
}

/** 一次改动之前的内容没有备份的原因；还在的、这一轮里备份过或新建的没有 */
function missingFrom({ path, action, blob, created, record }: Change): string | undefined {
  if (action === 'write-new') return '新建的，之前没有这个文件';
  if (created || blob !== undefined || (action !== 'write' && action !== 'delete')) return undefined;
  const reason = record.items.find(({ home, at, skipped }) => skipped && (home === path || at === path))?.skipped;
  return `之前的内容没有备份${reason ? `：${toSource(reason)}` : ''}`;
}

/** 一个路径的来历（{@link lineage}） */
interface Lineage {
  /** 旧版本，新的在前 */
  versions: Array<Backup | Missing>;
  /** 最近在这里的那个文件移走了的，它最后在哪；gone 为在那里又没了，more 为它移走之后又改过，那之后的旧版本列那里才看得到 */
  movedTo?: { path: string; gone: boolean; more: boolean };
  /** 动过这里的记录里最后收尾的那份看到的样子；还有没收尾的、没有记这里的为 undefined */
  after?: PathState;
  /**
   * 记着备份的各个文件此刻的路径（不在了的是最后在的），新动过的在前：在 path 与它里面的一组，与它同一个目录里的一组。path 自己、上级目录
   * 搬走过的，搬到的地方也算。备份的可能就是现在那一份，列给人看之前再比（{@link distinct}）
   */
  near(): string[][];
  /** at 那里的旧版本，同 versions 的算法 */
  versionsAt(at: string): Array<Backup | Missing>;
}

/** path（真实路径）的来历，changes 是各份记录的改动，按先后 */
export function lineage(changes: readonly Change[], path: string): Lineage {
  const asked = key(path);
  const files = new PathTree<Tracked>();
  /** 最近在这里的那个文件。起头当这里有一个 */
  let latest: Tracked = { path, content: new Set([asked]) };
  files.add(asked, latest);
  /** 它移走的时刻 */
  let left = 0;
  /** path，与它自己、上级目录搬走过的各次搬到的地方（{@link key}） */
  const homes = new Set([asked]);
  const put = (file: Tracked, at: string): Tracked => {
    file.path = at;
    file.content.add(key(at));
    if (key(at) === asked) latest = file;
    files.add(key(at), file);
    return file;
  };
  const add = (at: string) => put({ path: at, content: new Set() }, at);
  /** 在 at 与它下面的 */
  const under = (at: string) => files.under(key(at)).filter(({ gone }) => !gone);
  /** file 换了一份内容，或没了 */
  const renew = (file: Tracked, gone: boolean) => Object.assign(file, { gone, content: new Set([key(file.path)]) });

  const rows: Array<{ row: Backup | Missing; file: Tracked; content: Tracked['content'] }> = [];
  /** 动过这里的 */
  const records = new Set<ChangeRecord>();
  for (const change of changes) {
    const { path: from, toPath, action, at, record } = change;
    if (action === 'mkdir' || action === 'rmdir') continue;
    const arrives = toPath !== undefined && isInside(key(toPath), asked);
    if (arrives || isInside(key(from), asked)) records.add(record);
    const file = files.at(key(from))[0] ?? add(from);
    // 命令可能改过它的大小写
    file.path = from;
    const none = missingFrom(change);
    const row = backupOf(change) ?? (none === undefined ? undefined : { path: from, at, record, none });
    if (row) rows.push({ row, file, content: file.content });
    if (toPath !== undefined) {
      file.gone = false;
      for (const at of [...homes]) if (isInside(key(from), at)) homes.add(key(follow(at, from, toPath)));
      const moving = under(from);
      for (const each of moving) files.delete(key(each.path), each);
      // 移到的地方先前有的，被命令拿走了
      for (const each of files.under(key(toPath))) files.delete(key(each.path), each);
      for (const each of moving) {
        if (key(each.path) === asked) left = at;
        put(each, follow(each.path, from, toPath));
      }
      // 随目录移来的里有没有它，看不出来，当它有
      if (arrives && files.at(asked).length === 0) add(path);
      continue;
    }
    if (action === 'delete') {
      const lost = { at, record, none: '上级目录整个删掉了，里面的没有备份' };
      for (const each of under(from)) {
        if (each !== file) rows.push({ row: { path: each.path, ...lost }, file: each, content: each.content });
        renew(each, true);
      }
    } else renew(file, false);
  }

  const renewals = changes.filter(({ renewed }) => renewed);
  /** 备份之后移动时另写过一份换上的，内容没变：编号照换上的 */
  const renumbered = (row: Backup | Missing): Backup | Missing => {
    if (!('saved' in row)) return row;
    const idOf = (was: string, { at, renewed }: Change) => (at >= row.at && renewed![was]) || was;
    return { ...row, saved: { ...row.saved, id: renewals.reduce(idOf, row.saved.id) } };
  };
  const versionsAt = (path: string): Array<Backup | Missing> => {
    const at = key(path);
    const [current] = files.at(at);
    return rows
      .filter(({ file, content }) => content.has(at) || file === current)
      .map(({ row }) => renumbered(row))
      .reverse();
  };
  const near = (): string[][] => {
    const found = new Map<string, string>();
    for (const { row, file } of rows.toReversed()) if ('saved' in row) found.set(key(file.path), file.path);
    const all = [...found];
    const spots = [...homes];
    return [
      all.filter(([at]) => spots.some(spot => isInside(spot, at))),
      all.filter(([at]) => spots.some(spot => dirname(at) === dirname(spot))),
    ].map(group => group.map(([, spelled]) => spelled));
  };
  /** 收尾得最晚的，没收尾的算最晚 */
  const [last] = [...records].sort((a, b) => (b.settledAt ?? Infinity) - (a.settledAt ?? Infinity) || 0);
  return {
    versions: versionsAt(path),
    ...(key(latest.path) !== asked && {
      movedTo: {
        path: latest.path,
        gone: latest.gone === true || !files.at(key(latest.path)).includes(latest),
        more: rows.some(({ row, file, content }) => file === latest && !content.has(asked) && row.at > left),
      },
    }),
    after: Object.entries(last?.after ?? {}).find(([at]) => key(at) === asked)?.[1],
    near,
    versionsAt,
  };
}

/** version 不在这个路径的旧版本里的抛错 */
export function assertListed({ versions }: Lineage, version: Backup): void {
  if (!versions.some(each => 'id' in each && each.id === version.id)) throw new Error(NO_VERSION);
}

/**
 * 列给人看的：now（此刻的那个文件）就是的那一份不算旧版本；移走时备份过、之后没变又备份了一次的算一份；没有备份的，一轮里同一个原因说
 * 一次。都留新的那一行
 */
export function distinct(versions: ReadonlyArray<Backup | Missing>, now?: LocalItem): Array<Backup | Missing> {
  const same = ({ id, mtime, size }: Pick<LocalItem, 'id' | 'mtime' | 'size'>) => `${id} ${mtime} ${size}`;
  const seen = new Set<string>(now && [same(now)]);
  return versions.filter(each => {
    const one = 'saved' in each ? same(each.saved) : `${each.record.id} ${each.none}`;
    return !seen.has(one) && seen.add(one);
  });
}

/** path 此刻（那里有的是 now）与 after（{@link lineage}）不一样。没有可比的、读不出的不下结论 */
export const isChanged = async (
  view: LocalFiles,
  path: string,
  now: LocalItem | undefined,
  after: PathState | undefined,
): Promise<boolean> => after !== undefined && !(await unchanged(view, path, now, after).catch(() => true));
