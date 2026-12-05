// biome-ignore lint/style/noRestrictedImports: 新消息与归档在文件末尾追加，归档按位置读要的几行，按 inode、大小与修改时间核文件变了没有，改动先写同目录的临时文件再换上，存储服务没有这些；位置向存储服务要
import { mkdir, open, readdir, readFile, rename, rm, stat, truncate, writeFile } from 'node:fs/promises';
import { dirname, join } from 'node:path';
import {
  type MemoryService,
  type MetadataEntry,
  type MetadataOp,
  memory,
  type RecentMessageRecord,
  type RecentMessagesAcrossSessionsQuery,
} from '@aalis/api-memory';
import { storage, toStorageUri } from '@aalis/api-storage';
import { config, definePlugin, type Logger, lifecycle, logger, provide } from '@aalis/core';
import { defineConfig, parseConfig } from '@aalis/schema-config';
import { TextError, type TextRef, textOf } from '@aalis/schema-i18n';
import { CONTROL_KINDS, type Message, WellKnownMetadataKeys } from '@aalis/schema-message';
import { t } from './texts.js';

const configSchema = defineConfig({
  path: {
    type: 'string',
    label: t('pathLabel'),
    default: 'data:/memory',
    onInvalid: 'error',
    description: t('pathDescription'),
  },
  rangeQueryLimit: {
    type: 'number',
    label: t('rangeQueryLimitLabel'),
    default: 500,
    description: t('rangeQueryLimitDescription'),
  },
  crossSessionMaxLimit: {
    type: 'number',
    label: t('crossSessionMaxLimitLabel'),
    default: 1000,
    description: t('crossSessionMaxLimitDescription'),
  },
});

// ===== 文件 =====

/**
 * id（会话 id、命名空间）对应的文件名：小写字母、数字、`-` 与 `_` 原样，其余按 UTF-8 每个字节写成 `%XX`（大写十六进制）。
 * 一一对应；大写字母也转义，只差大小写的两个 id 在不分大小写的文件系统上不撞
 */
function fileName(id: string): string {
  let name = '';
  for (const byte of new TextEncoder().encode(id)) {
    const char = String.fromCharCode(byte);
    name += /[a-z0-9_-]/.test(char) ? char : `%${byte.toString(16).toUpperCase().padStart(2, '0')}`;
  }
  return name;
}

/** 文件名还原成 id（fileName 的逆）；不是由 id 转义出来的（手放进来的文件）为 undefined */
function idOf(name: string): string | undefined {
  try {
    const id = decodeURIComponent(name);
    return fileName(id) === name ? id : undefined;
  } catch {
    return undefined;
  }
}

/**
 * 本进程里各会话的队尾，键是会话的活跃文件。同一个会话上的读、追加与重写（两个文件都算）按调用的先后一个接一个做：两次重写
 * 不互相覆盖，追加不落在被换掉的旧文件上，读不到写了一半的行。放在模块上，同一个会话经哪个服务实例（如重载前后的两次激活）都
 * 排进同一队；落定时还是队尾的撤下。元数据文件按文件排
 */
const queues = new Map<string, Promise<void>>();

function serial<T>(file: string, task: () => Promise<T>): Promise<T> {
  const result = (queues.get(file) ?? Promise.resolve()).then(task);
  // 队尾只定先后，结果与错误经 result 交给调用方
  const tail = result.then(
    () => {},
    () => {},
  );
  queues.set(file, tail);
  void tail.then(() => {
    if (queues.get(file) === tail) queues.delete(file);
  });
  return result;
}

/** 文件或目录不在时为 undefined，别的错误照抛 */
async function ifPresent<T>(read: Promise<T>): Promise<T | undefined> {
  try {
    return await read;
  } catch (err) {
    if ((err as NodeJS.ErrnoException).code === 'ENOENT') return undefined;
    throw err;
  }
}

/**
 * 文件的身份：inode、大小与修改时间。手改（编辑器另存换了文件也算）、别的实例写过都会变，读过的内容按它核还能不能用。
 * 空文件与不在的文件一样没有内容，都为 undefined
 */
interface Stamp {
  ino: number;
  size: number;
  mtimeMs: number;
}

const stampOf = ({ ino, size, mtimeMs }: Stamp): Stamp | undefined => (size === 0 ? undefined : { ino, size, mtimeMs });

const sameStamp = (a: Stamp | undefined, b: Stamp | undefined) =>
  a?.ino === b?.ino && a?.size === b?.size && a?.mtimeMs === b?.mtimeMs;

async function stampFile(file: string): Promise<Stamp | undefined> {
  const stats = await ifPresent(stat(file));
  return stats && stampOf(stats);
}

/** 先写同目录的临时文件再换上：中途出错或崩溃时原文件不动，不会只写一半。同一个文件的写在队里一个接一个，临时文件名不撞 */
async function replaceFile(file: string, content: string | Buffer): Promise<void> {
  await mkdir(dirname(file), { recursive: true });
  const tmp = `${file}.tmp`;
  await writeFile(tmp, content);
  await rename(tmp, file);
}

/**
 * 在文件末尾追加 text（一行或几行，以换行结尾）；文件不以换行结尾（手改时删掉了末尾的换行）时先补一个，新的一行不接在上一行
 * 后面。交回追加之前与之后文件的身份，与 text 在文件里的起始位置
 */
async function appendText(file: string, text: string): Promise<{ before?: Stamp; after?: Stamp; at: number }> {
  await mkdir(dirname(file), { recursive: true });
  const handle = await open(file, 'a+');
  try {
    const stats = await handle.stat();
    const last = Buffer.from('\n');
    if (stats.size > 0) await handle.read(last, 0, 1, stats.size - 1);
    const lead = last[0] === 0x0a ? '' : '\n';
    await handle.appendFile(lead + text);
    return { before: stampOf(stats), after: stampOf(await handle.stat()), at: stats.size + lead.length };
  } finally {
    await handle.close();
  }
}

/** 是 JSON 对象（不是 null、数组与别的值） */
const isRecord = (value: unknown): value is Record<string, unknown> =>
  typeof value === 'object' && value !== null && !Array.isArray(value);

/** text 解析成 JSON 对象；解析不了或不是对象时抛 unreadable 给的错误，解析错误作 cause */
function parseRecord(text: string, unreadable: () => TextRef): Record<string, unknown> {
  let value: unknown;
  try {
    value = JSON.parse(text);
  } catch (cause) {
    throw new TextError(unreadable(), { cause });
  }
  if (!isRecord(value)) throw new TextError(unreadable());
  return value;
}

// ===== 消息 =====
//
// 每个会话两个文件，一行一条消息的 JSON：messages/<文件名>.jsonl 是活跃文件，放没归档的；archive/<文件名>.jsonl 是归档文件，
// 放归档的。完整历史按时间排，同毫秒的归档文件里的在前（各按文件里的先后）。归档时同一毫秒的一组只把按写入序的前缀搬进归档
// 文件，前缀之后再归档的带 archived: true 留在活跃文件（见 archiveSpan），这样排出的就是写入序。

/** 存下的消息都有时间戳：没给的写入时补上 */
type Stored = Message & { timestamp: number };

/** 活跃文件里的一行：一条消息与它归档了没有 */
interface Entry {
  message: Stored;
  archived: boolean;
}

/** 归档文件里的一行在索引里的样子：时间戳与在文件里的起止字节（不含换行） */
interface Row {
  ts: number;
  start: number;
  end: number;
}

/** 一行的写法：消息的全部字段原样，归档的在开头带 archived: true */
const toLine = ({ message, archived }: Entry) => `${JSON.stringify(archived ? { archived, ...message } : message)}\n`;

/** 一行消息：带数字 timestamp 的 JSON 对象。读不出时报错点名文件与行号，不跳过：跳过之后的重写会把这一行丢掉 */
function parseLine(line: string, file: string, n: number): Entry {
  const unreadable = () => t('lineUnreadable', { file, line: n });
  const { archived, ...message } = parseRecord(line, unreadable);
  if (typeof message.timestamp !== 'number') throw new TextError(unreadable());
  return { message: message as unknown as Stored, archived: archived === true };
}

const timeOf = (item: Row | Entry) => ('ts' in item ? item.ts : item.message.timestamp);

/** 按时间排好的 length 项（第 i 项的时间是 timeAt(i)）里，第一项时间不早于 ts（after 为真时晚于 ts）的位置 */
function search(length: number, timeAt: (i: number) => number, ts: number, after = false): number {
  let lo = 0;
  let hi = length;
  while (lo < hi) {
    const mid = (lo + hi) >> 1;
    const at = timeAt(mid);
    if (at < ts || (after && at === ts)) lo = mid + 1;
    else hi = mid;
  }
  return lo;
}

/** 两列按时间排好的合成一列，同毫秒 a 的在前（a 是归档文件的行时，排出的即完整历史的次序） */
function merge<A extends Row | Entry, B extends Row | Entry>(a: readonly A[], b: readonly B[]): Array<A | B> {
  const out: Array<A | B> = [];
  let i = 0;
  let j = 0;
  while (i < a.length || j < b.length) {
    if (j === b.length || (i < a.length && timeOf(a[i]) <= timeOf(b[j]))) out.push(a[i++]);
    else out.push(b[j++]);
  }
  return out;
}

/** 最后 n 项：n 为 0 时为空（slice(-0) 是全部），为 Infinity 时为全部 */
const last = <T>(items: readonly T[], n: number) => items.slice(Math.max(0, items.length - n));

/** 活跃文件里的各条，按时间升序、同毫秒按文件里的先后（即写入序）；空行跳过，文件不在时为空 */
async function readActive(file: string): Promise<Entry[]> {
  const text = (await ifPresent(readFile(file, 'utf8'))) ?? '';
  const entries: Entry[] = [];
  for (const [i, line] of text.split('\n').entries()) {
    if (line.trim()) entries.push(parseLine(line, file, i + 1));
  }
  // sort 是稳定的，同毫秒的保持文件里的先后
  return entries.sort((a, b) => a.message.timestamp - b.message.timestamp);
}

/** 把一行的三个数写进 data 的 at 处 */
function put(data: Float64Array, at: number, { ts, start, end }: Row): void {
  data[at] = ts;
  data[at + 1] = start;
  data[at + 2] = end;
}

/**
 * 归档文件的索引：各行按时间、同毫秒按文件里的先后排，每行三个数（时间戳、在文件里的起止字节（不含换行））挨着存在一个
 * Float64Array 里，几十万行不是几十万个对象。连同建索引时文件的身份
 */
class ArchiveIndex {
  constructor(
    private readonly data: Float64Array,
    readonly stamp: Stamp | undefined,
  ) {}

  /** 读整个文件建索引：每行都解析一遍，读不出的报错点名；文件不在时为空 */
  static async build(file: string, stamp: Stamp | undefined): Promise<ArchiveIndex> {
    const bytes = (await ifPresent(readFile(file))) ?? Buffer.alloc(0);
    const rows: Row[] = [];
    for (let start = 0, n = 1; start < bytes.length; n++) {
      const newline = bytes.indexOf(0x0a, start);
      const end = newline < 0 ? bytes.length : newline;
      const line = bytes.toString('utf8', start, end);
      if (line.trim()) rows.push({ ts: parseLine(line, file, n).message.timestamp, start, end });
      start = end + 1;
    }
    rows.sort((a, b) => a.ts - b.ts || a.start - b.start);
    const data = new Float64Array(rows.length * 3);
    for (const [i, row] of rows.entries()) put(data, i * 3, row);
    return new ArchiveIndex(data, stamp);
  }

  get size(): number {
    return this.data.length / 3;
  }

  private readonly timeAt = (i: number) => this.data[i * 3];

  /** 第 from 到 to（不含）行 */
  rows(from: number, to: number): Row[] {
    const rows: Row[] = [];
    for (let at = from * 3; at < to * 3; at += 3) {
      rows.push({ ts: this.data[at], start: this.data[at + 1], end: this.data[at + 2] });
    }
    return rows;
  }

  /** 时间在 [from, to] 之间的行 */
  between(from: number, to: number): Row[] {
    return this.rows(search(this.size, this.timeAt, from), search(this.size, this.timeAt, to, true));
  }

  /** 文件末尾追加了 rows（按时间排好）之后的索引：同毫秒的排在已有的之后 */
  appended(rows: readonly Row[], stamp: Stamp | undefined): ArchiveIndex {
    const data = new Float64Array(this.data.length + rows.length * 3);
    let i = 0;
    let j = 0;
    for (let at = 0; at < data.length; at += 3) {
      if (j === rows.length || (i < this.size && this.timeAt(i) <= rows[j].ts)) {
        for (let k = 0; k < 3; k++) data[at + k] = this.data[i * 3 + k];
        i++;
      } else {
        put(data, at, rows[j++]);
      }
    }
    return new ArchiveIndex(data, stamp);
  }
}

/** 按位置读归档文件时，相隔不到这么多字节的几行并成一次读 */
const READ_GAP = 64 * 1024;

/** 文件里 offset 这个位置所在的行号 */
async function lineAt(file: string, offset: number): Promise<number> {
  const bytes = await readFile(file);
  let n = 1;
  for (let i = bytes.indexOf(0x0a); i >= 0 && i < offset; i = bytes.indexOf(0x0a, i + 1)) n++;
  return n;
}

/** 读出归档文件里的这几行，按给的次序交回 */
async function readRows(file: string, rows: readonly Row[]): Promise<Stored[]> {
  if (rows.length === 0) return [];
  const byStart = [...rows].sort((a, b) => a.start - b.start);
  const read = new Map<Row, Stored>();
  const handle = await open(file, 'r');
  try {
    for (let i = 0; i < byStart.length; ) {
      let j = i + 1;
      while (j < byStart.length && byStart[j].start - byStart[j - 1].end <= READ_GAP) j++;
      const from = byStart[i].start;
      const bytes = Buffer.alloc(byStart[j - 1].end - from);
      await handle.read(bytes, 0, bytes.length, from);
      for (const row of byStart.slice(i, j)) {
        const line = bytes.toString('utf8', row.start - from, row.end - from);
        let entry: Entry;
        try {
          entry = parseLine(line, file, 0);
        } catch {
          // 建索引与追加时每一行都是读得出的：这里读不出是那之后文件被手改了。按此刻文件里这个位置所在的行号再解析一遍，报那个错
          entry = parseLine(line, file, await lineAt(file, row.start));
        }
        read.set(row, entry.message);
      }
      i = j;
    }
  } finally {
    await handle.close();
  }
  return rows.map(row => read.get(row) as Stored);
}

/** 从末尾往前找归档的消息时一次读这么多行 */
const SCAN_CHUNK = 1000;

/**
 * 一个会话在内存里的样子，各连同读的时候文件的身份：活跃文件解析好的各条；归档文件的索引（用到归档时才建），不留归档消息的
 * 内容。身份与文件此刻的不同时丢掉重读
 */
interface Session {
  active?: { entries: Entry[]; stamp?: Stamp };
  archive?: ArchiveIndex;
}

// ===== 元数据：每个命名空间一个 metadata/<文件名>.json，键到 { data, updatedAt } =====

/** 元数据文件里的各条，键到条目。文件不在时为空；文件不是 JSON 对象时报错点名，不当作空的：那样之后的写入会把它盖掉 */
async function readRecords(file: string): Promise<Map<string, unknown>> {
  const text = await ifPresent(readFile(file, 'utf8'));
  if (text === undefined) return new Map();
  return new Map(Object.entries(parseRecord(text, () => t('metadataFileUnreadable', { file }))));
}

/** 条目的数据：条目是带对象 data 的 JSON 对象时是这个对象，否则读不出 */
const dataOf = (record: unknown): Record<string, unknown> | undefined =>
  isRecord(record) && isRecord(record.data) ? record.data : undefined;

// ===== MemoryService 实现 =====

class FilesMemoryService implements MemoryService {
  /** 存放位置的本机目录：消息在 messages/ 与 archive/ 下，元数据在 metadata/ 下 */
  private readonly dir: string;
  private readonly rangeQueryLimit: number;
  private readonly crossSessionMaxLimit: number;
  /** listMetadata 跳过读不出的条目时由它点名 */
  private readonly logger: Pick<Logger, 'warn'>;
  /** 各会话读过的内容 */
  private readonly sessions = new Map<string, Session>();

  constructor(
    dir: string,
    opts: { rangeQueryLimit: number; crossSessionMaxLimit: number; logger: Pick<Logger, 'warn'> },
  ) {
    this.dir = dir;
    this.rangeQueryLimit = Math.max(1, opts.rangeQueryLimit);
    this.crossSessionMaxLimit = Math.max(1, opts.crossSessionMaxLimit);
    this.logger = opts.logger;
  }

  private activeFile(sessionId: string): string {
    return join(this.dir, 'messages', `${fileName(sessionId)}.jsonl`);
  }

  private archiveFile(sessionId: string): string {
    return join(this.dir, 'archive', `${fileName(sessionId)}.jsonl`);
  }

  private metadataFile(namespace: string): string {
    return join(this.dir, 'metadata', `${fileName(namespace)}.json`);
  }

  /** 在这个会话的队里做 task */
  private queued<T>(sessionId: string, task: (session: Session) => Promise<T>): Promise<T> {
    return serial(this.activeFile(sessionId), () => {
      let session = this.sessions.get(sessionId);
      if (!session) {
        session = {};
        this.sessions.set(sessionId, session);
      }
      return task(session);
    });
  }

  /** 活跃文件的各条：读过的、文件的身份没变时用读过的，变了（手改过、别的实例写过）重读。在队里调 */
  private async active(sessionId: string, session: Session): Promise<Entry[]> {
    const file = this.activeFile(sessionId);
    // 先取身份再读：两者之间文件被改时，记下的身份比内容旧，下次核对时重读
    const stamp = await stampFile(file);
    if (!session.active || !sameStamp(session.active.stamp, stamp)) {
      session.active = { entries: await readActive(file), stamp };
    }
    return session.active.entries;
  }

  /** 归档文件的索引，同 active */
  private async archive(sessionId: string, session: Session): Promise<ArchiveIndex> {
    const file = this.archiveFile(sessionId);
    const stamp = await stampFile(file);
    if (!session.archive || !sameStamp(session.archive.stamp, stamp)) {
      session.archive = await ArchiveIndex.build(file, stamp);
    }
    return session.archive;
  }

  /** 合并好的各项换成交给调用方的消息：归档的按位置读出，活跃的复制一份（读过的条目不交出去，调用方改了不影响存下的） */
  private async resolve(sessionId: string, items: readonly (Row | Entry)[]): Promise<Stored[]> {
    const rows = items.filter((item): item is Row => 'ts' in item);
    const messages = await readRows(this.archiveFile(sessionId), rows);
    const read = new Map(rows.map((row, i) => [row, messages[i]]));
    return items.map(item => ('ts' in item ? (read.get(item) as Stored) : structuredClone(item.message)));
  }

  /**
   * 换上改过的文件：rows 给的归档文件的行换成新的一行（值为 undefined 时连同换行删掉），整份读出、换上（换上之后文件的身份变了，
   * 索引下次用到时重建）；activeEntries 给了时活跃文件整份换上。先换归档文件，后一个出错时前一个已换上
   */
  private async rewrite(
    sessionId: string,
    session: Session,
    rows: ReadonlyMap<Row, string | undefined>,
    activeEntries?: Entry[],
  ): Promise<void> {
    if (rows.size > 0) {
      const file = this.archiveFile(sessionId);
      const bytes = await readFile(file);
      const parts: Buffer[] = [];
      let at = 0;
      for (const [row, line] of [...rows].sort(([a], [b]) => a.start - b.start)) {
        parts.push(bytes.subarray(at, row.start));
        if (line !== undefined) parts.push(Buffer.from(line.slice(0, -1)));
        at = line === undefined ? row.end + 1 : row.end;
      }
      parts.push(bytes.subarray(at));
      await replaceFile(file, Buffer.concat(parts));
    }
    if (activeEntries) {
      const file = this.activeFile(sessionId);
      await replaceFile(file, activeEntries.map(toLine).join(''));
      session.active = { entries: activeEntries, stamp: await stampFile(file) };
    }
  }

  async saveMessage(sessionId: string, message: Message): Promise<void> {
    // 这一行在调用时定下：写入排在队里，调用方之后改这个对象不影响存下的
    const line = toLine({ message: { ...message, timestamp: message.timestamp ?? Date.now() }, archived: false });
    await this.queued(sessionId, async session => {
      const { before, after } = await appendText(this.activeFile(sessionId), line);
      const cached = session.active;
      // 读过的与追加之前的文件相同时把这一条插进去；不同（手改过、别的实例写过）时丢掉，下次读时重读，不为写而读
      if (!cached || !sameStamp(cached.stamp, before)) {
        session.active = undefined;
        return;
      }
      const entry: Entry = { message: JSON.parse(line), archived: false };
      // 插在最后一条不晚于它的之后：同毫秒的按写入序
      let at = cached.entries.length;
      while (at > 0 && cached.entries[at - 1].message.timestamp > entry.message.timestamp) at--;
      cached.entries.splice(at, 0, entry);
      cached.stamp = after;
    });
  }

  async getHistory(sessionId: string, limit = 50): Promise<Message[]> {
    // 条数为 0 时为空，不带最后一条对话消息之后的标记
    if (limit === 0) return [];
    return this.queued(sessionId, async session => {
      // 只数对话消息：第 limit+1 新的那条之后的全部，夹在其间的事件标记一并带回；没有这一条（不超过 limit 条）时是全部
      const active = (await this.active(sessionId, session)).flatMap(e => (e.archived ? [] : [e.message]));
      const said = active.flatMap((m, i) => (CONTROL_KINDS.includes(m.kind ?? '') ? [] : [i]));
      const before = said[said.length - limit - 1];
      return structuredClone(active.slice(before === undefined ? 0 : before + 1));
    });
  }

  async countHistory(sessionId: string): Promise<number> {
    return this.queued(
      sessionId,
      async session =>
        (await this.active(sessionId, session)).filter(
          e => !e.archived && !CONTROL_KINDS.includes(e.message.kind ?? ''),
        ).length,
    );
  }

  async clearSession(sessionId: string): Promise<void> {
    await this.queued(sessionId, async () => {
      await rm(this.archiveFile(sessionId), { force: true });
      await rm(this.activeFile(sessionId), { force: true });
      this.sessions.delete(sessionId);
    });
  }

  /** 只删各会话的消息文件（含归档）；元数据由归属插件经 memory:clear 自行清理（见 api-memory 的 clearAll 契约） */
  async clearAll(): Promise<void> {
    // 只删 .jsonl：同目录的临时文件属于在途的重写，删掉它那次换上就失败。两个目录里同名的是同一个会话，排在它的队里删
    const names = new Set<string>();
    for (const sub of ['messages', 'archive']) {
      for (const name of (await ifPresent(readdir(join(this.dir, sub)))) ?? []) {
        if (name.endsWith('.jsonl')) names.add(name);
      }
    }
    await Promise.all(
      [...names].map(name =>
        serial(join(this.dir, 'messages', name), async () => {
          await rm(join(this.dir, 'archive', name), { force: true });
          await rm(join(this.dir, 'messages', name), { force: true });
        }),
      ),
    );
    this.sessions.clear();
  }

  async archiveSpan(sessionId: string, { count, keep }: { count: number; keep: readonly number[] }): Promise<number> {
    const kept = new Set(keep);
    return this.queued(sessionId, async session => {
      // 与 getHistory 同序数位置：时间，同毫秒按写入序；事件标记也占位置。读过的条目不改，换上之后才换
      let position = 0;
      let archived = 0;
      const marked = (await this.active(sessionId, session)).map(entry => {
        if (entry.archived) return entry;
        const at = position++;
        if (at >= count || kept.has(at)) return entry;
        archived++;
        return { ...entry, archived: true };
      });
      if (archived === 0) return 0;
      // 同一毫秒的一组里从组头起连续归档的搬进归档文件；碰到没归档的之后，这一组里归档的留在活跃文件（带 archived: true），
      // 等它前面的也归档了再搬：完整历史里同毫秒的归档文件里的在前，这样排出的仍是写入序
      const moved: Entry[] = [];
      const stay: Entry[] = [];
      let moving = false;
      for (const [i, entry] of marked.entries()) {
        if (i === 0 || marked[i - 1].message.timestamp !== entry.message.timestamp) moving = true;
        moving &&= entry.archived;
        (moving ? moved : stay).push(entry);
      }
      await this.moveToArchive(sessionId, session, moved, stay);
      return archived;
    });
  }

  /**
   * 把 moved 追加到归档文件，再把活跃文件整份换成 stay。活跃文件没换上时把归档文件截回追加之前、两边都不动；两步之间进程崩溃时
   * 搬的这几条在两个文件里各一份（见插件文档）
   */
  private async moveToArchive(sessionId: string, session: Session, moved: Entry[], stay: Entry[]): Promise<void> {
    const file = this.archiveFile(sessionId);
    // 归档文件里的都是归档的，不带 archived 标记
    const lines = moved.map(({ message }) => toLine({ message, archived: false }));
    const size = (await stampFile(file))?.size ?? 0;
    let appended: Awaited<ReturnType<typeof appendText>> | undefined;
    try {
      if (lines.length > 0) appended = await appendText(file, lines.join(''));
      await this.rewrite(sessionId, session, new Map(), stay);
    } catch (err) {
      if (lines.length > 0) await ifPresent(truncate(file, size));
      throw err;
    }
    if (!appended) return;
    const index = session.archive;
    // 索引建过、与追加之前的文件相同时把这几行并进去；不同时丢掉，下次用到时重建
    if (!index || !sameStamp(index.stamp, appended.before)) {
      session.archive = undefined;
      return;
    }
    let at = appended.at;
    const rows = moved.map((entry, i) => {
      const start = at;
      at += Buffer.byteLength(lines[i]);
      return { ts: entry.message.timestamp, start, end: at - 1 };
    });
    session.archive = index.appended(rows, appended.after);
  }

  async getFullHistory(sessionId: string, limit = 200): Promise<Message[]> {
    return this.queued(sessionId, async session => {
      const entries = await this.active(sessionId, session);
      const index = await this.archive(sessionId, session);
      // 完整历史的最后 limit 条只会出自两边各自的最后 limit 条
      const rows = index.rows(Math.max(0, index.size - limit), index.size);
      return this.resolve(sessionId, last(merge(rows, last(entries, limit)), limit));
    });
  }

  async getMessagesBySessionRange(
    sessionId: string,
    fromTs: number,
    toTs: number,
    roles?: Array<Message['role']>,
    excludeKinds?: string[],
  ): Promise<Message[]> {
    return this.queued(sessionId, async session => {
      const entries = await this.active(sessionId, session);
      const index = await this.archive(sessionId, session);
      const timeAt = (i: number) => entries[i].message.timestamp;
      const inRange = merge(
        index.between(fromTs, toTs),
        entries.slice(search(entries.length, timeAt, fromTs), search(entries.length, timeAt, toTs, true)),
      );
      // 按完整历史的次序一批批读，凑够上限就停：区间里用不到的归档不读
      const found: Stored[] = [];
      for (let i = 0; i < inRange.length && found.length < this.rangeQueryLimit; i += this.rangeQueryLimit) {
        for (const m of await this.resolve(sessionId, inRange.slice(i, i + this.rangeQueryLimit))) {
          // kind 缺省的不被 excludeKinds 排除，与另几家后端一致
          if ((!roles?.length || roles.includes(m.role)) && !(m.kind && excludeKinds?.includes(m.kind))) found.push(m);
        }
      }
      return found.slice(0, this.rangeQueryLimit);
    });
  }

  async getRecentMessagesAcrossSessions(query: RecentMessagesAcrossSessionsQuery): Promise<RecentMessageRecord[]> {
    const limit = Math.max(0, Math.min(query.limit, this.crossSessionMaxLimit));
    const roles: Array<Message['role']> = query.roles?.length ? query.roles : ['user', 'assistant'];
    const { kinds, excludeKinds, platform, sinceTs } = query;
    // kinds 只留这些 kind 的，没有 kind 的不留；excludeKinds 排除这些 kind 的，没有 kind 的不排除：与另几家后端一致
    const matches = ({ message: m, archived }: Entry) =>
      !archived &&
      roles.includes(m.role) &&
      (!kinds?.length || (m.kind !== undefined && kinds.includes(m.kind))) &&
      !(m.kind && excludeKinds?.includes(m.kind)) &&
      (typeof platform !== 'string' || m.metadata?.[WellKnownMetadataKeys.Platform] === platform);
    // 会话就是 messages/ 下的活跃文件，读过的只核身份
    const excluded = new Set(query.excludeSessionIds);
    const ids: string[] = [];
    for (const name of (await ifPresent(readdir(join(this.dir, 'messages')))) ?? []) {
      const id = name.endsWith('.jsonl') ? idOf(name.slice(0, -'.jsonl'.length)) : undefined;
      if (id !== undefined && !excluded.has(id)) ids.push(id);
    }
    const found = await Promise.all(
      ids.map(sessionId =>
        this.queued(sessionId, async session => {
          // 从末尾往前，每个会话至多取 limit 条：合起来最近的 limit 条不会更多地出自一个会话
          const entries = await this.active(sessionId, session);
          const picked: Array<{ sessionId: string; message: Stored }> = [];
          for (let i = entries.length - 1; i >= 0 && picked.length < limit; i--) {
            if (typeof sinceTs === 'number' && entries[i].message.timestamp < sinceTs) break;
            if (matches(entries[i])) picked.push({ sessionId, message: entries[i].message });
          }
          return picked;
        }),
      ),
    );
    // 新的在前取 limit 条，交回时按时间升序。读过的消息对象不就地改（改动都换成新的对象），出了队再复制也是读的那一刻的样子
    return found
      .flat()
      .sort((a, b) => b.message.timestamp - a.message.timestamp)
      .slice(0, limit)
      .reverse()
      .map(({ sessionId, message }) => ({ sessionId, message: structuredClone(message) }));
  }

  async updateMessageContent(sessionId: string, oldText: string, newText: string, recentLimit = 100): Promise<number> {
    // 从最新的往前数含 oldText 的（按字面、区分大小写），归档的也算
    const hit = (m: Message) => m.content?.includes(oldText) === true;
    const replaced = (m: Stored): Stored => ({ ...m, content: (m.content as string).replaceAll(oldText, newText) });
    return this.queued(sessionId, async session => {
      const entries = await this.active(sessionId, session);
      const index = await this.archive(sessionId, session);
      // 归档的从末尾往前一批批读，找到 recentLimit 条就停：合起来最近的 recentLimit 条不会更多地出自归档
      const archived = new Map<Row, Stored>();
      for (let end = index.size; end > 0 && archived.size < recentLimit; end -= SCAN_CHUNK) {
        const chunk = index.rows(Math.max(0, end - SCAN_CHUNK), end);
        const messages = await readRows(this.archiveFile(sessionId), chunk);
        for (let i = chunk.length - 1; i >= 0 && archived.size < recentLimit; i--) {
          if (hit(messages[i])) archived.set(chunk[i], messages[i]);
        }
      }
      const hits = entries.filter(e => hit(e.message));
      const chosen = last(merge([...archived.keys()].reverse(), hits), recentLimit);
      const changedRows = new Map<Row, string>();
      const changedEntries = new Set<Entry>();
      for (const item of chosen) {
        if ('ts' in item) {
          changedRows.set(item, toLine({ message: replaced(archived.get(item) as Stored), archived: false }));
        } else {
          changedEntries.add(item);
        }
      }
      await this.rewrite(
        sessionId,
        session,
        changedRows,
        changedEntries.size > 0
          ? entries.map(e => (changedEntries.has(e) ? { ...e, message: replaced(e.message) } : e))
          : undefined,
      );
      return chosen.length;
    });
  }

  async replaceMessageAt(
    sessionId: string,
    timestamp: number,
    content: string,
    metadata: Record<string, unknown>,
  ): Promise<number> {
    return this.queued(sessionId, async session => {
      const entries = await this.active(sessionId, session);
      const hitRows = (await this.archive(sessionId, session)).between(timestamp, timestamp);
      const old = await readRows(this.archiveFile(sessionId), hitRows);
      // 按写进文件的样子定下：读过的条目里不留调用方的 metadata 对象
      const replaced = (message: Stored): Stored => JSON.parse(JSON.stringify({ ...message, content, metadata }));
      let changed = hitRows.length;
      const next = entries.map(entry => {
        if (entry.message.timestamp !== timestamp) return entry;
        changed++;
        return { ...entry, message: replaced(entry.message) };
      });
      await this.rewrite(
        sessionId,
        session,
        new Map(hitRows.map((row, i) => [row, toLine({ message: replaced(old[i]), archived: false })])),
        changed > hitRows.length ? next : undefined,
      );
      return changed;
    });
  }

  async deleteMessagesByTimestamps(sessionId: string, timestamps: number[]): Promise<number> {
    const doomed = new Set(timestamps);
    return this.queued(sessionId, async session => {
      const entries = await this.active(sessionId, session);
      const index = await this.archive(sessionId, session);
      const hitRows = [...doomed].flatMap(ts => index.between(ts, ts));
      const next = entries.filter(e => !doomed.has(e.message.timestamp));
      await this.rewrite(
        sessionId,
        session,
        new Map(hitRows.map(row => [row, undefined])),
        next.length < entries.length ? next : undefined,
      );
      return hitRows.length + entries.length - next.length;
    });
  }

  // ----- 结构化元数据 -----

  /** 这个命名空间的各条，在队里读 */
  private records(namespace: string): Promise<Map<string, unknown>> {
    const file = this.metadataFile(namespace);
    return serial(file, () => readRecords(file));
  }

  async saveMetadata(namespace: string, key: string, data: Record<string, unknown>): Promise<void> {
    await this.commitMetadata([{ op: 'put', namespace, key, data }]);
  }

  async getMetadata(namespace: string, key: string): Promise<Record<string, unknown> | undefined> {
    const records = await this.records(namespace);
    if (!records.has(key)) return undefined;
    // 读不出的条目（手改或损坏）报错点名：当作没有的话，调用方随后的保存会把这一条盖掉
    const data = dataOf(records.get(key));
    if (!data) throw new TextError(t('metadataUnreadable', { namespace, key }));
    return data;
  }

  async listMetadata(namespace: string): Promise<MetadataEntry[]> {
    // 读不出的条目跳过并点名键，不让整个命名空间读失败；各插件整体清空命名空间时经 listMetadataKeys 列键，这些条目照样删掉。
    // 写入时间读不出（手加的条目没写、写成别的值）的照常返回，updatedAt 记 0
    const entries: MetadataEntry[] = [];
    for (const [key, record] of await this.records(namespace)) {
      const data = dataOf(record);
      if (!data) {
        this.logger.warn(`元数据 ${namespace}/${key} 的 data 不是对象，已跳过`);
        continue;
      }
      const { updatedAt } = record as { updatedAt?: unknown };
      entries.push({ key, data, updatedAt: typeof updatedAt === 'number' ? updatedAt : 0 });
    }
    // 按 key 升序，与另几家后端列出的顺序一致
    return entries.sort((a, b) => (a.key < b.key ? -1 : a.key > b.key ? 1 : 0));
  }

  async listMetadataKeys(namespace: string): Promise<string[]> {
    return [...(await this.records(namespace)).keys()].sort();
  }

  async deleteMetadata(namespace: string, key: string): Promise<void> {
    await this.commitMetadata([{ op: 'del', namespace, key }]);
  }

  async commitMetadata(ops: readonly MetadataOp[]): Promise<void> {
    // 先把整批的值序列化一遍：不可序列化的让整批不生效、一个文件都不动；值也在调用时定下（写入排在队里）
    const byNamespace = new Map<string, MetadataOp[]>();
    for (const op of ops) {
      const group = byNamespace.get(op.namespace) ?? [];
      group.push(op.op === 'put' ? { ...op, data: JSON.parse(JSON.stringify(op.data)) } : op);
      byNamespace.set(op.namespace, group);
    }
    // 一个命名空间一个文件，逐个换上：不是全成或全不成，出错时之前的命名空间已换上、出错的与之后的不动
    for (const [namespace, group] of byNamespace) {
      const file = this.metadataFile(namespace);
      await serial(file, async () => {
        const records = await readRecords(file);
        const updatedAt = Date.now();
        let changed = false;
        for (const op of group) {
          if (op.op === 'put') {
            records.set(op.key, { data: op.data, updatedAt });
            changed = true;
          } else if (records.delete(op.key)) {
            changed = true;
          }
        }
        // 没有改动（只删了不存在的键）时不写，也就不为没有数据的命名空间建文件
        if (changed) await replaceFile(file, `${JSON.stringify(Object.fromEntries(records), null, 2)}\n`);
      });
    }
  }
}

// ===== 插件入口 =====

export default definePlugin({
  name: '@aalis/plugin-memory-files',
  displayName: t('displayName'),
  subsystem: 'memory',
  configSchema,
  uses: {
    /** 存放位置由 storage 根解析（URI → 本地路径），没有它就不知道文件放在哪 */
    storage,
    provide,
    logger,
    lifecycle,
    config,
  },
  async apply(caps) {
    const cfg = parseConfig(configSchema, caps.config.use, caps.logger.use);
    const uri = cfg.path.trim() ? toStorageUri(cfg.path) : configSchema.path.default;
    let dir: string;
    try {
      dir = await caps.storage.use.resolveLocalPath(uri, 'write');
    } catch (err) {
      throw new TextError(t('pathUnresolvable', { uri, error: textOf(err) }), { cause: err });
    }

    // 关闭时等在途的读写落定：停机时进程随后退出，没做完的追加与换上会丢
    caps.lifecycle.use.onDispose(async () => {
      await Promise.all(queues.values());
    });

    const service = new FilesMemoryService(dir, {
      rangeQueryLimit: cfg.rangeQueryLimit,
      crossSessionMaxLimit: cfg.crossSessionMaxLimit,
      logger: caps.logger.use,
    });
    // 低于 sqlite 的 10 与 mongodb 的 5，高于 inmemory 的 -100：记忆后端同一时间只启用一个，与 sqlite 同时启用时选中 sqlite
    caps.provide.use(memory, service, { priority: 1 });
    caps.logger.use.info(`文件记忆已就绪: ${dir}`);
  },
});
