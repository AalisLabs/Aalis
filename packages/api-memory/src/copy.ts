// ----- 拷贝：把一家记忆的全部内容拷到另一家 -----
import type { Logger } from '@aalis/core';
import {
  type HistoryEntry,
  type MemoryService,
  type MetadataEntry,
  storedMessage,
  storedValue,
  unreadableKeys,
} from './index.js';

/** 一家记忆里的全部内容数出来的条数 */
export interface MemoryCounts {
  /** 有消息（活跃或归档）的会话 */
  sessions: number;
  /** 消息，活跃与归档的都算 */
  messages: number;
  /** 其中归档的 */
  archived: number;
  /** 有元数据的命名空间 */
  namespaces: number;
  /** 元数据条数，读不出的也算 */
  metadata: number;
}

/** copyMemory 的结果 */
export type CopyMemoryResult =
  /** 目标不空，没有拷：目标里的会话数与命名空间数 */
  | { copied: false; target: { sessions: number; namespaces: number } }
  /**
   * 拷了：source 是拷之前数的源；unreadable 是源里读不出（数据损坏、不是对象）、没有拷的元数据条数；比对两边不一样时
   * mismatch 点名第一处不一样的会话或命名空间（按 id 排序后的第一处）
   */
  | {
      copied: true;
      source: MemoryCounts;
      unreadable: number;
      mismatch?: { session: string } | { namespace: string };
    };

/** 途中隔多久写一条进度 */
const PROGRESS_INTERVAL_MS = 10_000;

/** 按页尾的时间戳一页页读完一个会话的完整历史 */
async function* pagesOf(mem: MemoryService, sessionId: string, pageSize: number): AsyncGenerator<HistoryEntry[]> {
  for (let after: number | undefined; ; ) {
    const page = await mem.readEntries(sessionId, { after, limit: pageSize });
    if (page.length === 0) return;
    yield page;
    after = page[page.length - 1].message.timestamp;
  }
}

/** 存下的两个值一样：按 JSON 的值比，值为 undefined 的键与没有这个键一样，null 与没有不一样 */
function same(a: unknown, b: unknown): boolean {
  if (a === b) return true;
  if (typeof a !== 'object' || typeof b !== 'object' || a === null || b === null) return false;
  if (Array.isArray(a)) return Array.isArray(b) && a.length === b.length && a.every((v, i) => same(v, b[i]));
  if (Array.isArray(b)) return false;
  const keys = (o: object) => Object.keys(o).filter(k => (o as Record<string, unknown>)[k] !== undefined);
  const [ka, kb] = [keys(a), keys(b)];
  const rb = b as Record<string, unknown>;
  return (
    ka.length === kb.length && ka.every(k => Object.hasOwn(rb, k) && same((a as Record<string, unknown>)[k], rb[k]))
  );
}

/** 源与目标里的一条一样：源这一边按存的规则规整（目标存下的就是规整后的样子） */
const sameEntry = (from: HistoryEntry, to: HistoryEntry) =>
  from.archived === to.archived && same(storedMessage(from.message), to.message);
const sameMetadata = (from: MetadataEntry, to: MetadataEntry | undefined) =>
  to !== undefined && from.updatedAt === to.updatedAt && same(storedValue(from.data), to.data);

/** 比对时和交回结果前按同一口径数完整历史，同毫秒内追加也算新写入。 */
async function fingerprint(
  source: MemoryService,
  sessionId: string,
  pageSize: number,
  onPage: () => void,
  target?: MemoryService,
) {
  let count = 0;
  let last: HistoryEntry | undefined;
  for (;;) {
    const after: number | undefined = last?.message.timestamp;
    const [page, other] = await Promise.all([
      source.readEntries(sessionId, { after, limit: pageSize }),
      target?.readEntries(sessionId, { after, limit: pageSize }),
    ]);
    if (other && (page.length !== other.length || !page.every((entry, i) => sameEntry(entry, other[i]))))
      return undefined;
    if (page.length === 0) return { count, last };
    count += page.length;
    last = page[page.length - 1];
    onPage();
  }
}

/** 两边一个命名空间读得出的条目一样（键、data 与 updatedAt） */
async function sameNamespace(source: MemoryService, target: MemoryService, namespace: string) {
  const [from, to] = await Promise.all([source.listMetadata(namespace), target.listMetadata(namespace)]);
  const byKey = new Map(to.map(entry => [entry.key, entry]));
  return from.length === to.length && from.every(entry => sameMetadata(entry, byKey.get(entry.key)));
}

/** 两边各自列出的 id 合起来排好序：只在一边有的也要比 */
const union = (a: readonly string[], b: readonly string[]) => [...new Set([...a, ...b])].sort();

/**
 * 把 source 的全部内容（各会话的完整历史连同归档与否、各命名空间的元数据连同写入时间）拷到 target，只用 MemoryService 的方法，
 * 任意两家之间都用它：
 * 1. target 要是空的（listSessions 与 listMetadataNamespaces 都为空），不空就不拷，交回 target 里有多少。
 * 2. 数源：会话、消息、其中归档的、命名空间、元数据条数。
 * 3. 拷：会话按完整历史的次序一页页读（readEntries）、一页页写（appendEntries）；命名空间整个读出（listMetadata），一次提交
 *    （commitMetadata，带原来的 updatedAt）。读不出的元数据条目拷不了，计入 unreadable。
 * 4. 比对：两边各读一遍，会话与命名空间按 id 排序逐个比，消息逐字段与归档与否、元数据的 data 与 updatedAt。源这一边按存的规则
 *    （storedMessage、storedValue）规整后再比：源里以前写下的、不合规则的值（如规则之外的字段）拷过去照规则存，不算不一样。
 *    交回前再核对源的会话列表及每个会话的条数与末条记录，变化时报不一致。不加锁，核对之后发生的写入不在本次结果里。
 * 途中每 10 秒经 logger 写一条进度。中途出错（读写失败、提供者下线）时抛出，target 里已写进的留着。
 * pageSize 是一页读写的条数（正整数），缺省 1000
 */
export async function copyMemory(
  source: MemoryService,
  target: MemoryService,
  { logger, pageSize = 1000 }: { logger: Pick<Logger, 'info'>; pageSize?: number },
): Promise<CopyMemoryResult> {
  const [targetSessions, targetNamespaces] = await Promise.all([
    target.listSessions(),
    target.listMetadataNamespaces(),
  ]);
  if (targetSessions.length > 0 || targetNamespaces.length > 0) {
    return { copied: false, target: { sessions: targetSessions.length, namespaces: targetNamespaces.length } };
  }

  let lastReport = Date.now();
  /** 隔够了就写一条进度 */
  const progress = (step: string) => {
    if (Date.now() - lastReport < PROGRESS_INTERVAL_MS) return;
    lastReport = Date.now();
    logger.info(`拷贝记忆：${step}`);
  };

  const sessions = (await source.listSessions()).sort();
  const namespaces = (await source.listMetadataNamespaces()).sort();
  const counts: MemoryCounts = {
    sessions: sessions.length,
    messages: 0,
    archived: 0,
    namespaces: namespaces.length,
    metadata: 0,
  };
  for (const [i, sessionId] of sessions.entries()) {
    for await (const page of pagesOf(source, sessionId, pageSize)) {
      counts.messages += page.length;
      for (const entry of page) if (entry.archived) counts.archived++;
      progress(`数源，第 ${i + 1}/${sessions.length} 个会话，已数 ${counts.messages} 条消息`);
    }
  }
  for (const namespace of namespaces) counts.metadata += (await source.listMetadataKeys(namespace)).length;

  let copied = 0;
  for (const [i, sessionId] of sessions.entries()) {
    for await (const page of pagesOf(source, sessionId, pageSize)) {
      await target.appendEntries(sessionId, page);
      copied += page.length;
      progress(`拷消息，第 ${i + 1}/${sessions.length} 个会话，已拷 ${copied}/${counts.messages} 条`);
    }
  }
  let unreadable = 0;
  for (const [i, namespace] of namespaces.entries()) {
    // 读不出的：列出的键里 listMetadata 没有交回的（同 clearMetadataNamespaces）
    const [keys, entries] = await Promise.all([source.listMetadataKeys(namespace), source.listMetadata(namespace)]);
    unreadable += unreadableKeys(keys, entries).length;
    await target.commitMetadata(
      entries.map(({ key, data, updatedAt }) => ({ op: 'put' as const, namespace, key, data, updatedAt })),
    );
    progress(`拷元数据，第 ${i + 1}/${namespaces.length} 个命名空间`);
  }

  // 比对时重新列两边：拷贝途中源里新开的会话、新加的命名空间也要比到
  const compared = union(await source.listSessions(), await target.listSessions());
  const snapshots = new Map<string, NonNullable<Awaited<ReturnType<typeof fingerprint>>>>();
  for (const [i, sessionId] of compared.entries()) {
    const report = () => progress(`比对，第 ${i + 1}/${compared.length} 个会话`);
    const snapshot = await fingerprint(source, sessionId, pageSize, report, target);
    if (!snapshot) return { copied: true, source: counts, unreadable, mismatch: { session: sessionId } };
    snapshots.set(sessionId, snapshot);
  }
  for (const namespace of union(await source.listMetadataNamespaces(), await target.listMetadataNamespaces())) {
    if (!(await sameNamespace(source, target, namespace)))
      return { copied: true, source: counts, unreadable, mismatch: { namespace } };
  }
  for (const sessionId of union(compared, await source.listSessions())) {
    if (
      !same(snapshots.get(sessionId), await fingerprint(source, sessionId, pageSize, () => progress('交回前再核对源')))
    )
      return { copied: true, source: counts, unreadable, mismatch: { session: sessionId } };
  }
  return { copied: true, source: counts, unreadable };
}
