// ════════════════════════════════════════════════════════════
// 终端的聊天区：一张条目表，每项是一段本地行（审批结算行、没有发出的一行）、会话协议的一个时间线条目，或一个被打断的回合。条目
// 按 itemId 原地更新，新的接在后面，推送带 insertBefore 的排在那一条之前（同 WebUI 的时间线）；超过上限从最早的裁。订上会话时
// 快照里的条目整份换掉表里的条目，本地行留着。本地行与时间线条目在重绘时按窗口宽度排成行。
// 段与行只由时间线条目算，与 WebUI 时间线同一份输入：相邻、turnId 相同的条目成一段；一段是还在跑的这一轮的最后一段时，末尾那一组
// 不收。回合条目不进表，只用来认这一轮还在不在跑、最近一轮是哪一轮：单独记，表裁头时还在跑的一轮不会因为回合条目被裁掉就当成收了
// 尾。被打断的回合收尾时另占一项。它是最近一轮且没有在跑的回合时，提示里另写怎么接着做。本地行与被打断的回合不切段，按
// 到达先后插在行与行之间，落在收起的一组内部时排到这一组之后
// ════════════════════════════════════════════════════════════

import { type Entry, type Row, rowsOf } from './fold.js';
import type { TimelineItem } from './session-view.js';

/** 聊天区最多留这么多项 */
const MAX_ENTRIES = 300;

type LocalBlock = { lines: (width: number) => string[] };

/** 表里的一项：一段本地行、一个条目，或一个被打断的回合（回合 id） */
type LogEntry = LocalBlock | { item: Entry } | { interrupted: string };

/**
 * 排好的一项：一段本地行，一行（一个条目，或收起的一组），或一个被打断的回合（为真时它是最近一轮、没有在跑的回合，可以接着做）
 */
type Part = LocalBlock | { row: Row } | { interrupted: boolean };

/** 未读按它计：有字或附件的回复，与画出来的通知（指令的回复、宿主的提示等；会话里的一步不画） */
const isNews = (item: Entry) =>
  (item.kind === 'agent-message' && (item.text.trim() !== '' || item.attachments.length > 0)) ||
  (item.kind === 'notice' && item.step === undefined);

/** 相邻、turnId 相同的条目成一段，逐段交出行；open 是还在跑的回合 */
function rowsIn(items: readonly Entry[], open: ReadonlySet<string>, taskRunning: (taskId: string) => boolean): Row[] {
  const runs: Array<{ turnId?: string; items: Entry[] }> = [];
  const lastOf = new Map<string, number>();
  for (const item of items) {
    const { turnId } = item;
    if (turnId !== undefined) {
      const last = runs.at(-1);
      if (last?.turnId === turnId) {
        last.items.push(item);
        continue;
      }
      lastOf.set(turnId, runs.length);
    }
    runs.push({ turnId, items: [item] });
  }
  return runs.flatMap(({ items, turnId }, index) =>
    rowsOf(items, turnId !== undefined && open.has(turnId) && lastOf.get(turnId) === index, taskRunning),
  );
}

export class ChatLog {
  private readonly entries: LogEntry[] = [];
  private readonly byId = new Map<string, { item: Entry }>();
  /** 还在跑的回合：回合条目还没带结局 */
  private readonly open = new Set<string>();
  /** 最近一轮：最近开始的回合，订上会话时取快照里最后一个回合 */
  private latest: string | undefined;

  /** 追加一段本地行 */
  append(lines: LocalBlock['lines']): void {
    this.entries.push({ lines });
    this.trim();
  }

  /** 换了会话：全部清掉 */
  clear(): void {
    this.entries.length = 0;
    this.byId.clear();
    this.open.clear();
    this.latest = undefined;
  }

  /** 快照替换时间线。本地行跟在前方最近的保留项之后，没有保留项时放在开头。 */
  load(items: readonly TimelineItem[]): void {
    const previous = this.entries.splice(0);
    this.byId.clear();
    this.open.clear();
    for (const item of items) {
      this.upsert(item);
      if (item.kind === 'turn') this.latest = item.turnId;
    }
    let anchor: LogEntry | undefined;
    for (const entry of previous) {
      if ('lines' in entry) {
        this.entries.splice(anchor ? this.entries.indexOf(anchor) + 1 : 0, 0, entry);
        anchor = entry;
      } else if ('item' in entry) anchor = this.byId.get(entry.item.itemId) ?? anchor;
      else anchor = this.entries.find(e => 'interrupted' in e && e.interrupted === entry.interrupted) ?? anchor;
    }
    this.trim();
  }

  /**
   * 条目按 itemId 原地更新、新的接在后面，带 insertBefore 且那一条还在的排在它之前，replace 为真的不放（它在已裁掉的更早部分里）；
   * 回合条目只记这一轮还在不在跑、开始时记成最近一轮，不进表：insertBefore 指向它时接在后面，它在写下回合记录之前本来就在这一轮的
   * 最下面；带着被打断的结局来时，这个回合接在最后占一项（已占过的不再占）。交回它是不是刚成了要计未读的一项（同一项的更新不再计）
   */
  upsert(item: TimelineItem, insertBefore?: string, replace?: boolean): boolean {
    if (item.kind === 'turn') {
      const { turnId, outcome } = item;
      if (outcome === undefined) {
        this.open.add(turnId);
        this.latest = turnId;
      } else this.open.delete(turnId);
      if (
        outcome === 'interrupted' &&
        !this.entries.some(entry => 'interrupted' in entry && entry.interrupted === turnId)
      ) {
        this.entries.push({ interrupted: turnId });
        this.trim();
      }
      return false;
    }
    const entry = this.byId.get(item.itemId);
    if (!entry && replace) return false;
    const fresh = isNews(item) && !(entry && isNews(entry.item));
    if (entry) entry.item = item;
    else {
      const added = { item };
      const anchor = insertBefore === undefined ? undefined : this.byId.get(insertBefore);
      const at = anchor ? this.entries.indexOf(anchor) : -1;
      if (at < 0) this.entries.push(added);
      else this.entries.splice(at, 0, added);
      this.byId.set(item.itemId, added);
      this.trim();
    }
    return fresh;
  }

  /** 流式增量接在她的正文后面（聊天区只画她的正文）；交回它是不是刚成了要计未读的一项 */
  delta(itemId: string, text: string): boolean {
    const entry = this.byId.get(itemId);
    if (entry?.item.kind !== 'agent-message') return false;
    const before = isNews(entry.item);
    entry.item = { ...entry.item, text: entry.item.text + text };
    return !before && isNews(entry.item);
  }

  /** 按到达先后排好的各项；taskRunning 是转到后台的调用的任务还在跑 */
  layout(taskRunning: (taskId: string) => boolean): Part[] {
    const position = new Map<string, number>();
    const items: Entry[] = [];
    const locals: Array<{ at: number; part: Part }> = [];
    this.entries.forEach((entry, at) => {
      if ('item' in entry) {
        position.set(entry.item.itemId, at);
        items.push(entry.item);
      } else if ('lines' in entry) locals.push({ at, part: entry });
      else locals.push({ at, part: { interrupted: entry.interrupted === this.latest && this.open.size === 0 } });
    });
    const parts: Part[] = [];
    let next = 0;
    for (const row of rowsIn(items, this.open, taskRunning)) {
      // 一行从它第一个条目到达的位置算：先到的本地行排在它前面，后到的（含落在收起的一组内部的）排在它后面
      const at = position.get(('group' in row ? row.group[0] : row.item).itemId) as number;
      for (; next < locals.length && locals[next].at < at; next++) parts.push(locals[next].part);
      parts.push({ row });
    }
    for (; next < locals.length; next++) parts.push(locals[next].part);
    return parts;
  }

  private trim(): void {
    for (const gone of this.entries.splice(0, this.entries.length - MAX_ENTRIES)) {
      if ('item' in gone) this.byId.delete(gone.item.itemId);
    }
  }
}
