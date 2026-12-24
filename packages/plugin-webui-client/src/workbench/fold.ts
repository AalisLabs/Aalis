import { tr } from '../language';
import { t } from '../texts';
import type { Item, TimelineItem } from './live-session';

// 时间线收起工具调用的规则（见 Timeline.tsx 头注），不带 React 与样式。终端用的是同一份（终端客户端 cli 的 src/fold.ts，按那个包的
// MIT 发布），两份由 test/architecture/tool-call-fold-parity.test.ts 钉住

type ToolCallItem = Item<'tool-call'>;
/** 一段里的条目：回合条目不在段里 */
type Entry = Exclude<TimelineItem, Item<'turn'>>;

/** 一段里的一项：一个条目，或收成一行的同一批工具调用 */
type Row = { item: Entry } | { group: ToolCallItem[] };

/** 认得的展示：种类按加法扩展，服务端比客户端新时会发来认不出的种类，当没声明 */
export const displayOf = ({ display }: ToolCallItem) =>
  display?.kind === 'command' || display?.kind === 'file-change' ? display : undefined;
export const kindOf = (display: ToolCallItem['display']) => display?.kind ?? 'generic';

/** 等人批准的调用要在时间线上单独占一行 */
export const awaitingApproval = (
  item: ToolCallItem,
): item is ToolCallItem & { approvalId: string; settlement?: undefined } =>
  item.approvalId !== undefined && item.settlement === undefined;

/** 不占行的条目：只为找工具、本身不做事的调用（lookup），也不把一批隔开；失败的与等审批的照常显示 */
export const hidden = (item: Entry) =>
  item.kind === 'tool-call' && item.lookup === true && item.status !== 'failed' && !awaitingApproval(item);

/** 还没结束：正在生成参数、排着或在跑 */
export const unfinished = (
  item: ToolCallItem,
): item is ToolCallItem & { status: 'generating' | 'queued' | 'running' } =>
  item.status === 'generating' || item.status === 'queued' || item.status === 'running';

/** 收起会藏掉要看的东西；taskVisible 表示后台任务仍需直接展示 */
const holding = (call: ToolCallItem, taskVisible: (taskId: string) => boolean) =>
  awaitingApproval(call) ||
  call.status === 'failed' ||
  unfinished(call) ||
  (call.taskId !== undefined && taskVisible(call.taskId));

export function rowsOf(items: readonly Entry[], live: boolean, taskVisible: (taskId: string) => boolean): Row[] {
  const rows: Row[] = [];
  /** 挨着的同一批工具调用：两个起收成一行 */
  let batch: ToolCallItem[] = [];
  const flush = (atEnd: boolean) => {
    if (batch.length >= 2 && !batch.some(call => holding(call, taskVisible)) && !(live && atEnd)) {
      rows.push({ group: batch });
    } else rows.push(...batch.map(item => ({ item })));
    batch = [];
  };
  for (const item of items) {
    if (hidden(item)) continue;
    // 没有批次的工具调用与别的条目各占一行，并把这一批隔开
    const call = item.kind === 'tool-call' && item.batch !== undefined ? item : undefined;
    if (call?.batch !== batch[0]?.batch) flush(false);
    if (call) batch.push(call);
    else rows.push({ item });
  }
  flush(true);
  return rows;
}

const KIND_COUNTS = {
  command: 'callKindCommand',
  'file-change': 'callKindFileChange',
  generic: 'callKindOther',
} as const;

export function groupSummary(calls: readonly ToolCallItem[]) {
  const counts = new Map<keyof typeof KIND_COUNTS, number>();
  for (const call of calls) {
    const kind = kindOf(displayOf(call));
    counts.set(kind, (counts.get(kind) ?? 0) + 1);
  }
  const count = calls.length;
  if (counts.size > 1) {
    const kinds = [...counts].map(([kind, n]) => t(KIND_COUNTS[kind], { count: n }));
    return { kind: 'generic' as const, summary: tr('callsMixed', { count, kinds }) };
  }
  const [kind] = counts.keys();
  const label = kind === 'command' ? 'callsCommands' : kind === 'file-change' ? 'callsFileChanges' : 'callsTools';
  return { kind, summary: tr(label, { count }) };
}
