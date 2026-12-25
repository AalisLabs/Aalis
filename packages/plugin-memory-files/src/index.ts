// biome-ignore lint/style/noRestrictedImports: 新消息与归档在文件末尾追加，消息按位置读要的几行，按 inode、大小与修改时间核文件变了没有，改动先写同目录的临时文件再换上，存储服务没有这些；位置向存储服务要
import { mkdir, open, readdir, readFile, rename, rm, stat, truncate, writeFile } from 'node:fs/promises';
import { basename, dirname, join } from 'node:path';
import {
  type ArchiveVerifier,
  type HistoryEntry,
  isRecord,
  isStoredMessage,
  last,
  type MemoryService,
  type MessageSearchQuery,
  type MetadataOp,
  memory,
  queryLimit,
  type RecentMessagesAcrossSessionsQuery,
  replaceLiteral,
  searchMatcher,
  storedEntries,
  storedMessage,
  storedValue,
} from '@aalis/api-memory';
import { storage, toStorageUri } from '@aalis/api-storage';
import type {} from '@aalis/api-webui'; // 加载插件定义的 subsystem 字段声明
import {
  config,
  definePlugin,
  type Logger,
  lifecycle,
  liveConfig,
  logger,
  optional,
  ownHostConfig,
  provide,
} from '@aalis/core';
import { defineConfig, type LiveConfigOf, parseConfig } from '@aalis/schema-config';
import { TextError, type TextRef, textOf, toSource } from '@aalis/schema-i18n';
import { CONTROL_KINDS, type Message } from '@aalis/schema-message';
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
    live: true,
    description: t('rangeQueryLimitDescription'),
  },
  crossSessionMaxLimit: {
    type: 'number',
    label: t('crossSessionMaxLimitLabel'),
    default: 1000,
    live: true,
    description: t('crossSessionMaxLimitDescription'),
  },
});

// ===== 文件 =====

/**
 * id（会话 id、命名空间）对应的文件名：小写字母、数字、`-` 与 `_` 原样，其余按 UTF-8 每个字节写成 `%XX`（大写十六进制）。
 * 空串用 ~，含落单代理项的 id 用 ~ 后接 UTF-16LE 十六进制。大写字母也转义，只差大小写的两个 id 在不分大小写的文件系统上不撞
 */
function fileName(id: string): string {
  if (!id || /[\ud800-\udfff]/u.test(id)) return `~${Buffer.from(id, 'utf16le').toString('hex')}`;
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
    const id = name.startsWith('~') ? Buffer.from(name.slice(1), 'hex').toString('utf16le') : decodeURIComponent(name);
    return fileName(id) === name ? id : undefined;
  } catch {
    return undefined;
  }
}

/** 只列能按转义规则还原 id 的文件，按需返回 id 或完整文件名。目录不在时为空 */
async function namesIn(dir: string, ext: string, result: 'id' | 'file' = 'id'): Promise<string[]> {
  const names: string[] = [];
  for (const name of (await ifPresent(readdir(dir))) ?? []) {
    const id = name.endsWith(ext) ? idOf(name.slice(0, name.length - ext.length)) : undefined;
    if (id !== undefined) names.push(result === 'file' ? name : id);
  }
  return names;
}

/**
 * 本进程里各会话的队尾，键是会话的活跃文件。同一个会话上的读、追加与重写（两个文件都算）按调用的先后一个接一个做：两次重写
 * 不互相覆盖，追加不落在被换掉的旧文件上，读不到写了一半的行。放在模块上，同一个会话经哪个服务实例（如重载前后的两次激活）都
 * 排进同一队；落定时还是队尾的撤下。元数据文件按文件排
 */
const queues = new Map<string, Promise<void>>();

function serial<T>(file: string, task: () => Promise<T>): Promise<T> {
  // 全部清空排在 messages 目录上，随后排入的会话操作也要等它。
  const result = Promise.all([queues.get(file), queues.get(dirname(file))]).then(task);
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
 * 文件的身份：inode、大小与修改时间。手改（编辑器另存换了文件也算）、别的实例写过都会变，建过的位置表按它核还能不能用。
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

/**
 * 先写同目录的临时文件再换上：中途出错或崩溃时原文件不动，不会只写一半。同一个文件的写在队里一个接一个，临时文件名不撞。
 * 交回换上的文件的身份，在改名之前取（改名不动 inode、大小与修改时间）：改名成了就是换上了，之后没有会出错的步骤
 */
async function replaceFile(file: string, content: string | Buffer): Promise<Stamp | undefined> {
  const dir = dirname(file);
  await mkdir(dir, { recursive: true });
  const digest = await crypto.subtle.digest('SHA-256', new TextEncoder().encode(basename(file)));
  const tmp = join(dir, `${Buffer.from(digest).toString('hex')}.tmp`);
  await writeFile(tmp, content);
  const stamp = stampOf(await stat(tmp));
  await rename(tmp, file);
  return stamp;
}

/**
 * 在文件末尾追加 text（一行或几行，以换行结尾）；文件不以换行结尾（手改时删掉了末尾的换行）时先补一个，新的一行不接在上一行
 * 后面。交回追加之前与之后文件的身份，与 text 在文件里的起始位置。写到一半失败（如磁盘满）时截回追加之前的长度再抛：留下的半行
 * 读不出，这个会话之后的读写都会报错
 */
async function appendText(file: string, text: string): Promise<{ before?: Stamp; after?: Stamp; at: number }> {
  await mkdir(dirname(file), { recursive: true });
  const handle = await open(file, 'a+');
  try {
    const stats = await handle.stat();
    const last = Buffer.from('\n');
    if (stats.size > 0) await handle.read(last, 0, 1, stats.size - 1);
    const lead = last[0] === 0x0a ? '' : '\n';
    try {
      await handle.appendFile(lead + text);
      return { before: stampOf(stats), after: stampOf(await handle.stat()), at: stats.size + lead.length };
    } catch (cause) {
      await handle.truncate(stats.size).catch(err => {
        throw new TextError(t('halfLineLeft', { file, error: textOf(cause), truncateError: textOf(err) }), { cause });
      });
      throw cause;
    }
  } finally {
    await handle.close();
  }
}

/** appendText 交回的：追加之前与之后文件的身份，追加的内容在文件里的起始位置 */
type Appended = Awaited<ReturnType<typeof appendText>>;

// ===== 消息 =====
//
// 每个会话两个文件，一行一条消息的 JSON：messages/<文件名>.jsonl 是活跃文件，放没归档的；archive/<文件名>.jsonl 是归档文件，
// 放归档的。完整历史按时间排，同毫秒的归档文件里的在前（各按文件里的先后）。归档时同一毫秒的一组只把按写入序的前缀搬进归档
// 文件，前缀之后再归档的带 archived: true 留在活跃文件（见 archiveSpan），这样排出的就是写入序。
// 两个文件在内存里都只留位置表（LineIndex），消息用到才按位置读；改动只换改到的行，别的行一字不动。

type Entry = ReturnType<typeof storedEntries>[number];
type Stored = Entry['message'];

/**
 * 位置表里的一行：所在的文件、时间戳、在文件里的起止字节（不含换行），与不读内容就要用到的两个标记：带没带 archived: true
 * （活跃文件里带的不进取历史、数条数与跨会话查询）、是不是事件标记（取历史与数条数不数）
 */
interface Row {
  file: string;
  ts: number;
  start: number;
  end: number;
  archived: boolean;
  control: boolean;
}

/** 一行的写法：消息存下的样子（storedMessage），归档的在开头带 archived: true */
const toLine = ({ message, archived }: Entry) => `${JSON.stringify(archived ? { archived, ...message } : message)}\n`;

const decoder = new TextDecoder('utf-8', { fatal: true });
/** 建表时跳过空行。已按位置找到的记录必须读得出，报错时才回查行号。 */
function parseLine(bytes: Uint8Array, file: string, n: number): Entry | undefined {
  const unreadable = () => t('lineUnreadable', { file, line: n });
  let value: unknown;
  try {
    const line = decoder.decode(bytes);
    if (n && !line.trim()) return;
    value = JSON.parse(line);
  } catch (cause) {
    throw new TextError(unreadable(), { cause });
  }
  if (!isRecord(value)) throw new TextError(unreadable());
  const { archived, role, content, timestamp } = value;
  // 只取 storedMessage 保存的字段。可选字段写 null 与省略同义。
  const message: Record<string, unknown> = { role, content, timestamp };
  for (const key of ['kind', 'name', 'toolCallId', 'reasoningContent', 'toolCalls', 'metadata', 'segments']) {
    if (value[key] != null) message[key] = value[key];
  }
  if (!isStoredMessage(message) || (archived !== undefined && typeof archived !== 'boolean'))
    throw new TextError(unreadable());
  return { message, archived: archived === true };
}

/** file 里起止在 start、end 的一行（内容是 entry）在位置表里的样子 */
const rowOf = (file: string, { message, archived }: Entry, start: number, end: number): Row => ({
  file,
  ts: message.timestamp,
  start,
  end,
  archived,
  control: CONTROL_KINDS.includes(message.kind ?? ''),
});

/** 两列按时间排好的行合成一列，同毫秒 a 的在前（a 是归档文件的行时，排出的即完整历史的次序） */
function merge<T>(a: readonly T[], b: readonly T[], time: (item: T) => number): T[] {
  const out: T[] = [];
  let i = 0;
  let j = 0;
  while (i < a.length || j < b.length) {
    if (j === b.length || (i < a.length && time(a[i]) <= time(b[j]))) out.push(a[i++]);
    else out.push(b[j++]);
  }
  return out;
}

/** 位置表每行占几个数：时间戳、起、止、标记（带 archived: true 为 1，事件标记为 2） */
const STRIDE = 4;

/** 建位置表时一次读进的字节数 */
const LOAD_CHUNK = 1024 * 1024;

/** 把一行写进 data 的 at 处 */
function put(data: Float64Array, at: number, { ts, start, end, archived, control }: Row): void {
  data[at] = ts;
  data[at + 1] = start;
  data[at + 2] = end;
  data[at + 3] = (archived ? 1 : 0) | (control ? 2 : 0);
}

/**
 * 一个文件的位置表：各行按时间、同毫秒按文件里的先后排，每行几个数（见 STRIDE）挨着存在一个 Float64Array 里，几十万行不是几十万
 * 个对象；不留消息的内容。连同建表时文件的身份
 */
class LineIndex {
  private constructor(
    readonly file: string,
    private readonly data: Float64Array,
    readonly stamp: Stamp | undefined,
  ) {}

  /** 排好的各行存成表 */
  static of(file: string, rows: readonly Row[], stamp: Stamp | undefined): LineIndex {
    const data = new Float64Array(rows.length * STRIDE);
    for (const [i, row] of rows.entries()) put(data, i * STRIDE, row);
    return new LineIndex(file, data, stamp);
  }

  /**
   * 文件此刻的表：建过的（built）与文件的身份相同时就用它；不同（没建过、手改过、别的实例写过）时一块块读完整个文件重建，每行都
   * 解析一遍，读不出的报错点名。文件不在时为空
   */
  static async load(file: string, built: LineIndex | undefined): Promise<LineIndex> {
    // 先取身份再读：两者之间文件被改时，记下的身份比内容旧，下次核对时重建
    const stamp = await stampFile(file);
    if (built && sameStamp(built.stamp, stamp)) return built;
    const rows: Row[] = [];
    let n = 1;
    const pending: Buffer[] = [];
    let start = 0;
    const take = () => {
      const bytes = pending.length === 1 ? pending[0] : Buffer.concat(pending);
      pending.length = 0;
      const entry = parseLine(bytes, file, n++);
      if (entry) rows.push(rowOf(file, entry, start, start + bytes.length));
      start += bytes.length + 1;
    };
    const handle = await ifPresent(open(file, 'r'));
    if (handle) {
      try {
        // 一块块读，不把整个文件读进内存：块里的完整行逐行解析，块末没完的一行拷出来接上下一块
        const chunk = Buffer.allocUnsafe(LOAD_CHUNK);
        for (;;) {
          const { bytesRead: read } = await handle.read(chunk, 0, LOAD_CHUNK, null);
          if (!read) break;
          const bytes = chunk.subarray(0, read);
          let from = 0;
          for (let newline = bytes.indexOf(0x0a); newline >= 0; newline = bytes.indexOf(0x0a, from)) {
            pending.push(bytes.subarray(from, newline));
            take();
            from = newline + 1;
          }
          if (from < read) pending.push(Buffer.from(bytes.subarray(from)));
        }
        if (pending.length) take();
      } finally {
        await handle.close();
      }
    }
    // sort 是稳定的，同毫秒的保持文件里的先后
    rows.sort((a, b) => a.ts - b.ts);
    return LineIndex.of(file, rows, stamp);
  }

  get size(): number {
    return this.data.length / STRIDE;
  }

  timestamp(i: number): number {
    return this.data[i * STRIDE];
  }

  /** 第 i 行 */
  row(i: number): Row {
    const at = i * STRIDE;
    const flags = this.data[at + 3];
    return {
      file: this.file,
      ts: this.data[at],
      start: this.data[at + 1],
      end: this.data[at + 2],
      archived: (flags & 1) !== 0,
      control: (flags & 2) !== 0,
    };
  }

  /** 第 from 到 to（不含）行 */
  rows(from = 0, to = this.size): Row[] {
    const rows: Row[] = [];
    for (let i = from; i < to; i++) rows.push(this.row(i));
    return rows;
  }

  /** 第一行时间不早于 ts（after 为真时晚于 ts）的位置 */
  search(ts: number, after = false): number {
    let lo = 0;
    let hi = this.size;
    while (lo < hi) {
      const mid = (lo + hi) >> 1;
      const at = this.timestamp(mid);
      if (at < ts || (after && at === ts)) lo = mid + 1;
      else hi = mid;
    }
    return lo;
  }

  /** 文件末尾追加了 rows（按时间排好）之后的表：同毫秒的排在已有的之后。不晚于每一新行的已有行整段搬过去 */
  appended(rows: readonly Row[], stamp: Stamp | undefined): LineIndex {
    const length = this.data.length + rows.length * STRIDE;
    // 顺序追加只写尾部，容量不足时倍增。视图长度始终只含实际行。
    if (!this.size || rows[0].ts >= this.timestamp(this.size - 1)) {
      const capacity = this.data.buffer.byteLength / Float64Array.BYTES_PER_ELEMENT;
      let data: Float64Array;
      if (length <= capacity) data = new Float64Array(this.data.buffer, 0, length);
      else {
        data = new Float64Array(Math.max(length, capacity * 2)).subarray(0, length);
        data.set(this.data);
      }
      for (const [i, row] of rows.entries()) put(data, this.data.length + i * STRIDE, row);
      return new LineIndex(this.file, data, stamp);
    }
    const data = new Float64Array(length);
    let i = 0;
    let at = 0;
    for (const row of rows) {
      const upTo = this.search(row.ts, true);
      data.set(this.data.subarray(i * STRIDE, upTo * STRIDE), at);
      at += (upTo - i) * STRIDE;
      i = upTo;
      put(data, at, row);
      at += STRIDE;
    }
    data.set(this.data.subarray(i * STRIDE), at);
    return new LineIndex(this.file, data, stamp);
  }
}

/** 同一毫秒的全部记录，归档在前，活跃在后。 */
function atTimestamp(archive: LineIndex, active: LineIndex, ts: number): Row[] {
  return [archive, active].flatMap(index => index.rows(index.search(ts), index.search(ts, true)));
}

/**
 * 文件末尾追加了 entries（写成的各行是 lines，appendText 交回 appended）之后的位置表：表（index）建过、与追加之前的文件相同时
 * 把新行并进去；不同（没建过、手改过、别的实例写过）时为 undefined，下次用到时重建，不为写而读
 */
function afterAppend(
  index: LineIndex | undefined,
  entries: readonly Entry[],
  lines: readonly string[],
  appended: Appended,
): LineIndex | undefined {
  if (!index || !sameStamp(index.stamp, appended.before)) return undefined;
  let at = appended.at;
  const rows = entries.map((entry, i) => {
    const start = at;
    at += Buffer.byteLength(lines[i]);
    return rowOf(index.file, entry, start, at - 1);
  });
  return index.appended(rows, appended.after);
}

/** 从两张表的指定位置起按完整历史顺序取行，同毫秒先取归档文件。 */
function readInOrder(archive: LineIndex, active: LineIndex, i: number, j: number) {
  return (): Row | undefined => {
    if (i < archive.size && (j === active.size || archive.timestamp(i) <= active.timestamp(j))) return archive.row(i++);
    return j < active.size ? active.row(j++) : undefined;
  };
}

/** 按位置读文件时，相隔不到这么多字节的几行并成一次读 */
const READ_GAP = 64 * 1024;

/** 文件里 offset 这个位置所在的行号 */
async function lineAt(file: string, offset: number): Promise<number> {
  const bytes = await readFile(file);
  let n = 1;
  for (let i = bytes.indexOf(0x0a); i >= 0 && i < offset; i = bytes.indexOf(0x0a, i + 1)) n++;
  return n;
}

/** 按位置读出这几行（可以出自两个文件），按给的次序交回 */
async function readRows(rows: readonly Row[]): Promise<Stored[]> {
  const read = new Map<Row, Stored>();
  for (const file of new Set(rows.map(row => row.file))) {
    const byStart = rows.filter(row => row.file === file).sort((a, b) => a.start - b.start);
    const handle = await open(file, 'r');
    try {
      for (let i = 0; i < byStart.length; ) {
        let j = i + 1;
        while (j < byStart.length && byStart[j].start - byStart[j - 1].end <= READ_GAP) j++;
        const from = byStart[i].start;
        const bytes = Buffer.alloc(byStart[j - 1].end - from);
        await handle.read(bytes, 0, bytes.length, from);
        for (; i < j; i++) {
          const row = byStart[i];
          try {
            read.set(row, parseLine(bytes.subarray(row.start - from, row.end - from), file, 0)!.message);
          } catch (cause) {
            throw new TextError(t('lineUnreadable', { file, line: await lineAt(file, row.start) }), { cause });
          }
        }
      }
    } finally {
      await handle.close();
    }
  }
  return rows.map(row => read.get(row) as Stored);
}

/** 从末尾往前找时一次读这么多行 */
const SCAN_CHUNK = 1000;

/** 从表的末尾往前、到第 from 行为止，一批 chunk 行地按位置读 wanted 的行，留下 keep 的消息，凑够 limit 条就停；新的在前 */
async function scanBack(
  index: LineIndex,
  { from = 0, chunk, limit }: { from?: number; chunk: number; limit: number },
  keep: (message: Stored) => boolean,
  wanted?: (row: Row) => boolean,
): Promise<Array<{ row: Row; message: Stored }>> {
  const found: Array<{ row: Row; message: Stored }> = [];
  for (let end = index.size; end > from && found.length < limit; end -= chunk) {
    const batch = index.rows(Math.max(from, end - chunk), end);
    const rows = wanted ? batch.filter(wanted) : batch;
    const messages = await readRows(rows);
    for (let i = rows.length - 1; i >= 0 && found.length < limit; i--) {
      if (keep(messages[i])) found.push({ row: rows[i], message: messages[i] });
    }
  }
  return found;
}

/**
 * 文件内容 bytes（表是 index）里 changes 给的行（键是行的起点）换成 entry 写成的一行，entry 为 undefined 时连同换行删掉；别的行
 * 一字不动。交回改好的内容与它的各行：次序同 index，改到的按新的一行，其余挪到新的位置
 */
function splice(
  bytes: Buffer,
  index: LineIndex,
  changes: ReadonlyMap<number, Entry | undefined>,
): { bytes: Buffer; rows: Row[] } {
  const rows = index.rows();
  const removed = new Set<Row>();
  const parts: Buffer[] = [];
  /** bytes 里拼到了哪里 */
  let at = 0;
  /** 前面的改动让这一行挪了多少字节 */
  let shift = 0;
  for (const row of [...rows].sort((a, b) => a.start - b.start)) {
    const { start, end } = row;
    row.start += shift;
    row.end += shift;
    if (!changes.has(start)) continue;
    const entry = changes.get(start);
    parts.push(bytes.subarray(at, start));
    if (entry) {
      const line = Buffer.from(toLine(entry).slice(0, -1));
      parts.push(line);
      at = end;
      shift += line.length - (end - start);
      Object.assign(row, rowOf(row.file, entry, row.start, row.start + line.length));
    } else {
      at = end + 1;
      shift -= end + 1 - start;
      removed.add(row);
    }
  }
  parts.push(bytes.subarray(at));
  return { bytes: Buffer.concat(parts), rows: rows.filter(row => !removed.has(row)) };
}

/**
 * 换上 index 的文件改过的样子（见 splice；changes 里出自别的文件的行不管），交回换上之后的表，不重建。读文件时先核身份：建表
 * 之后被改过（手改、别的实例写过）时表里的位置对不上，不写、报错，下次用到时重建
 */
async function rewrite(index: LineIndex, changes: ReadonlyMap<Row, Entry | undefined>): Promise<LineIndex> {
  const own = new Map<number, Entry | undefined>();
  for (const [row, entry] of changes) if (row.file === index.file) own.set(row.start, entry);
  if (own.size === 0) return index;
  const handle = await open(index.file, 'r');
  let bytes: Buffer;
  try {
    if (!sameStamp(stampOf(await handle.stat()), index.stamp)) {
      throw new TextError(t('fileChanged', { file: index.file }));
    }
    bytes = await handle.readFile();
  } finally {
    await handle.close();
  }
  const next = splice(bytes, index, own);
  return LineIndex.of(index.file, next.rows, await replaceFile(index.file, next.bytes));
}

/** 一个会话在内存里的样子：两个文件的位置表，各在第一次用到时建，文件的身份与建表时的不同时重建 */
interface Session {
  active?: LineIndex;
  archive?: LineIndex;
}

// ===== 元数据：一条一个 metadata/<命名空间的文件名>/<键的文件名>.json，内容是 { data, updatedAt } =====

/**
 * 一条元数据的文件内容读成条目：data 与写入时间（缺失或非有限数时为 0）。不是 data 为对象的 JSON 对象时读不出，报错点名
 * 命名空间、键与文件，带上原因：解析的报错（原错误放在 cause 里），或是哪里的形状不对
 */
function entryOf(
  bytes: Uint8Array,
  at: { namespace: string; key: string; file: string },
): { data: Record<string, unknown>; updatedAt: number } {
  const unreadable = (reason: string | TextRef) => t('metadataUnreadable', { ...at, reason });
  let value: unknown;
  try {
    value = JSON.parse(decoder.decode(bytes));
  } catch (cause) {
    throw new TextError(unreadable(textOf(cause)), { cause });
  }
  if (!isRecord(value)) throw new TextError(unreadable(t('notJsonObject')));
  if (value.data === undefined) throw new TextError(unreadable(t('dataMissing')));
  if (!isRecord(value.data)) throw new TextError(unreadable(t('dataNotObject')));
  return {
    data: value.data,
    updatedAt: typeof value.updatedAt === 'number' && Number.isFinite(value.updatedAt) ? value.updatedAt : 0,
  };
}

// ===== MemoryService 实现 =====

/** 交回此刻的两个条数上限：每次查询开头读一次，配置改了，下一次查询就用新值 */
type Limits = () => LiveConfigOf<typeof configSchema>;

class FilesMemoryService implements MemoryService {
  /** 存放位置的本机目录：消息在 messages/ 与 archive/ 下，元数据在 metadata/ 下 */
  private readonly dir: string;
  private readonly limits: Limits;
  /** listMetadata 跳过读不出的条目时由它点名 */
  private readonly logger: Pick<Logger, 'warn'>;
  /** 各会话的位置表 */
  private readonly sessions = new Map<string, Session>();

  constructor(dir: string, opts: { limits: Limits; logger: Pick<Logger, 'warn'> }) {
    this.dir = dir;
    this.limits = opts.limits;
    this.logger = opts.logger;
  }

  private activeFile(sessionId: string): string {
    return join(this.dir, 'messages', `${fileName(sessionId)}.jsonl`);
  }

  private archiveFile(sessionId: string): string {
    return join(this.dir, 'archive', `${fileName(sessionId)}.jsonl`);
  }

  private metadataDir(namespace: string): string {
    return join(this.dir, 'metadata', fileName(namespace));
  }

  private metadataFile(namespace: string, key: string): string {
    return join(this.metadataDir(namespace), `${fileName(key)}.json`);
  }

  /** 在这个会话的队里做 task */
  private queued<T>(sessionId: string, task: (session: Session) => Promise<T>): Promise<T> {
    return serial(this.activeFile(sessionId), async () => {
      const session: Session = this.sessions.get(sessionId) ?? {};
      try {
        return await task(session);
      } finally {
        if (session.active?.size || session.archive?.size) this.sessions.set(sessionId, session);
        else this.sessions.delete(sessionId);
      }
    });
  }

  /** 活跃文件的位置表（见 LineIndex.load）。在队里调 */
  private async active(sessionId: string, session: Session): Promise<LineIndex> {
    session.active = await LineIndex.load(this.activeFile(sessionId), session.active);
    return session.active;
  }

  /** 归档文件的位置表，同 active */
  private async archive(sessionId: string, session: Session): Promise<LineIndex> {
    session.archive = await LineIndex.load(this.archiveFile(sessionId), session.archive);
    return session.archive;
  }

  /** 两个文件里改到的行换上（见 rewrite）：先归档文件后活跃文件，后一个出错时前一个已换上 */
  private async rewriteBoth(
    session: Session,
    active: LineIndex,
    archive: LineIndex,
    changes: ReadonlyMap<Row, Entry | undefined>,
  ): Promise<void> {
    session.archive = await rewrite(archive, changes);
    session.active = await rewrite(active, changes);
  }

  async saveMessage(sessionId: string, message: Message): Promise<void> {
    // 这一行在调用时定下：写入排在队里，调用方之后改这个对象不影响存下的
    const entry: Entry = { message: storedMessage(message), archived: false };
    const line = toLine(entry);
    await this.queued(sessionId, async session => {
      const active = await this.active(sessionId, session);
      session.active = afterAppend(active, [entry], [line], await appendText(active.file, line));
    });
  }

  async appendEntries(sessionId: string, entries: readonly HistoryEntry[]): Promise<void> {
    if (entries.length === 0) return;
    // 这几行在调用时定下（同 saveMessage）
    const stored = storedEntries(entries);
    await this.queued(sessionId, async session => {
      // 接在完整历史的末尾，与 archiveSpan 搬进归档文件的规则同一条：一毫秒的一组里从组头起连着归档的进归档文件；活跃文件里
      // 已有这一毫秒的之后，归档的带 archived: true 留在活跃文件。完整历史里同毫秒的归档文件里的在前，读回的就是给的先后
      const active = await this.active(sessionId, session);
      let activeTs = active.size > 0 ? active.timestamp(active.size - 1) : undefined;
      const batches: Record<'archive' | 'active', Entry[]> = { archive: [], active: [] };
      for (const entry of stored) {
        if (entry.archived && entry.message.timestamp !== activeTs) {
          // 归档文件里的都是归档的，不带 archived 标记
          batches.archive.push({ message: entry.message, archived: false });
        } else {
          batches.active.push(entry);
          activeTs = entry.message.timestamp;
        }
      }
      // 先归档文件后活跃文件，后一个出错时前一个已写
      for (const kind of ['archive', 'active'] as const) {
        const batch = batches[kind];
        if (!batch.length) continue;
        const file = kind === 'active' ? active.file : this.archiveFile(sessionId);
        const lines = batch.map(toLine);
        const appended = await appendText(file, lines.join(''));
        session[kind] = afterAppend(session[kind], batch, lines, appended);
      }
    });
  }

  async readEntries(sessionId: string, { after, limit }: { after?: number; limit: number }): Promise<HistoryEntry[]> {
    return this.queued(sessionId, async session => {
      const active = await this.active(sessionId, session);
      const archive = await this.archive(sessionId, session);
      // 两个表各从晚于 after 的第一行起，按完整历史的次序（同毫秒的归档文件里的在前）一行行取：取够 limit 行之后取完最后一行
      // 所在的那一毫秒为止。只取要的这些行，不排整个会话
      const i = after === undefined ? 0 : archive.search(after, true);
      const j = after === undefined ? 0 : active.search(after, true);
      const next = readInOrder(archive, active, i, j);
      const rows: Row[] = [];
      for (let row = next(); row && (rows.length < limit || row.ts === rows[rows.length - 1].ts); row = next()) {
        rows.push(row);
      }
      const messages = await readRows(rows);
      return rows.map((row, k) => ({ message: messages[k], archived: row.archived || row.file === archive.file }));
    });
  }

  private async activeIds() {
    const dir = join(this.dir, 'messages');
    await queues.get(dir);
    return namesIn(dir, '.jsonl');
  }

  listSessions() {
    return this.track(async () => {
      // messages/ 与 archive/ 下的会话文件，只列有消息的：两个文件都没有一行（空文件、只有空行）的不算。一个个建位置表，不同时
      // 读进几个会话
      const ids = new Set([...(await this.activeIds()), ...(await namesIn(join(this.dir, 'archive'), '.jsonl'))]);
      const listed: string[] = [];
      for (const id of ids) {
        const size = await this.queued(
          id,
          async session => (await this.active(id, session)).size + (await this.archive(id, session)).size,
        );
        if (size > 0) listed.push(id);
      }
      return listed;
    });
  }

  async getHistory(sessionId: string, limit = 50): Promise<Message[]> {
    // 条数为 0 时为空，不带最后一条对话消息之后的标记
    if (limit === 0) return [];
    return this.queued(sessionId, async session => {
      const index = await this.active(sessionId, session);
      // 只数对话消息：从末尾往前数到第 limit+1 新的那条，取它之后的全部活跃消息，夹在其间的事件标记一并带回；没有这一条（不超过
      // limit 条）时是全部
      let from = limit >= index.size ? 0 : index.size;
      for (let said = 0; from > 0; from--) {
        const row = index.row(from - 1);
        if (!row.archived && !row.control && ++said > limit) break;
      }
      return readRows(index.rows(from).filter(row => !row.archived));
    });
  }

  async countHistory(sessionId: string): Promise<number> {
    return this.queued(sessionId, async session => {
      const index = await this.active(sessionId, session);
      let count = 0;
      for (let i = 0; i < index.size; i++) {
        const row = index.row(i);
        if (!row.archived && !row.control) count++;
      }
      return count;
    });
  }

  async clearSession(sessionId: string): Promise<void> {
    await this.queued(sessionId, async session => {
      await rm(this.archiveFile(sessionId), { force: true });
      await rm(this.activeFile(sessionId), { force: true });
      session.active = session.archive = undefined;
    });
  }

  /** 只删各会话的消息文件（含归档）；元数据由归属插件经 memory:clear 自行清理（见 api-memory 的 clearAll 契约） */
  clearAll() {
    const dir = join(this.dir, 'messages');
    // 调用时截取各会话队尾，首次写入可能还没建文件。删除在目录队列里执行，避免等到排在清空之后的会话读写。
    const pending = [...queues].filter(([file]) => dirname(file) === dir).map(([, tail]) => tail);
    return serial(dir, async () => {
      await Promise.all(pending);
      for (const folder of [join(this.dir, 'archive'), dir]) {
        for (const name of await namesIn(folder, '.jsonl', 'file')) {
          await rm(join(folder, name), { force: true });
        }
      }
      this.sessions.clear();
    });
  }

  async archiveSpan(
    sessionId: string,
    { count, keep }: { count: number; keep: readonly number[] },
    verify?: ArchiveVerifier,
  ): Promise<number> {
    const kept = new Set(keep);
    return this.queued(sessionId, async session => {
      const index = await this.active(sessionId, session);
      const rows = index.rows();
      // 与 getHistory 同序数位置：时间，同毫秒按写入序；事件标记也占位置
      const selected: Row[] = [];
      for (const row of rows) {
        if (selected.length === count) break;
        if (!row.archived) selected.push(row);
      }
      verify?.(await readRows(selected));
      const archiving = new Set(selected.filter((_, i) => !kept.has(i)));
      if (archiving.size === 0) return 0;
      // 同一毫秒的一组里从组头起连续归档的搬进归档文件；碰到没归档的之后，这一组里归档的留在活跃文件（改写成带 archived: true），
      // 等它前面的也归档了再搬：完整历史里同毫秒的归档文件里的在前，这样排出的仍是写入序
      const moved: Row[] = [];
      const marked: Row[] = [];
      let moving = false;
      for (const [i, row] of rows.entries()) {
        if (i === 0 || rows[i - 1].ts !== row.ts) moving = true;
        moving &&= row.archived || archiving.has(row);
        if (moving) moved.push(row);
        else if (archiving.has(row)) marked.push(row);
      }
      const messages = await readRows([...moved, ...marked]);
      const changes = new Map<Row, Entry | undefined>(moved.map(row => [row, undefined]));
      for (const [i, row] of marked.entries())
        changes.set(row, { message: messages[moved.length + i], archived: true });
      await this.moveToArchive(sessionId, session, index, messages.slice(0, moved.length), changes);
      return archiving.size;
    });
  }

  /**
   * 把 moved 追加到归档文件，再按 changes 换上活跃文件（搬走的行删掉，归档了留下的行改写）。活跃文件没换上时尝试把归档文件截回追加
   * 之前；两步之间进程崩溃时搬的这几条在两个文件里各一份（见插件文档）
   */
  private async moveToArchive(
    sessionId: string,
    session: Session,
    active: LineIndex,
    moved: Stored[],
    changes: ReadonlyMap<Row, Entry | undefined>,
  ): Promise<void> {
    const file = this.archiveFile(sessionId);
    // 归档文件里的都是归档的，不带 archived 标记
    const entries = moved.map(message => ({ message, archived: false }));
    const lines = entries.map(toLine);
    const appended = lines.length > 0 ? await appendText(file, lines.join('')) : undefined;
    try {
      session.active = await rewrite(active, changes);
    } catch (err) {
      if (appended) await ifPresent(truncate(file, appended.before?.size ?? 0));
      throw err;
    }
    if (appended)
      session.archive = afterAppend(session.archive ?? LineIndex.of(file, [], undefined), entries, lines, appended);
  }

  async restoreArchived(sessionId: string, { after, at }: { after: number; at: readonly number[] }): Promise<number> {
    const listed = new Set(at);
    const hit = (row: Row) => row.ts > after || listed.has(row.ts);
    return this.queued(sessionId, async session => {
      const active = await this.active(sessionId, session);
      const archive = await this.archive(sessionId, session);
      const returning = archive.rows().filter(hit);
      const marked = active.rows().filter(row => row.archived && hit(row));
      // 归档文件里的排在同毫秒活跃文件里的之前，搬回来只能追加在末尾：同一毫秒里原本就在活跃文件的也接在它们后面重写一遍
      const stamps = new Set(returning.map(row => row.ts));
      const behind = active.rows().filter(row => stamps.has(row.ts));
      const moved = merge(returning, behind, row => row.ts);
      const unmarked = marked.filter(row => !stamps.has(row.ts));
      const messages = await readRows([...moved, ...unmarked]);
      const changes = new Map<Row, Entry | undefined>(behind.map(row => [row, undefined]));
      for (const [i, row] of unmarked.entries())
        changes.set(row, { message: messages[moved.length + i], archived: false });
      let grown: LineIndex | undefined = active;
      if (moved.length > 0) {
        const entries = messages.slice(0, moved.length).map(message => ({ message, archived: false }));
        const lines = entries.map(toLine);
        const appended = await appendText(active.file, lines.join(''));
        grown = afterAppend(active, entries, lines, appended);
        try {
          if (!grown) throw new TextError(t('fileChanged', { file: active.file }));
          session.archive = await rewrite(archive, new Map(returning.map(row => [row, undefined])));
        } catch (err) {
          await truncate(active.file, appended.before?.size ?? 0);
          throw err;
        }
      }
      session.active = await rewrite(grown, changes);
      return returning.length + marked.length;
    });
  }

  async getFullHistory(sessionId: string, limit = 200): Promise<Message[]> {
    return this.queued(sessionId, async session => {
      const active = await this.active(sessionId, session);
      const archive = await this.archive(sessionId, session);
      // 完整历史的最后 limit 条只会出自两边各自的最后 limit 条
      const tail = (index: LineIndex) => index.rows(Math.max(0, index.size - limit));
      const rows = merge(tail(archive), tail(active), row => row.ts);
      return readRows(last(rows, limit));
    });
  }

  async getMessagesBySessionRange(sessionId: string, fromTs: number, toTs: number): Promise<Message[]> {
    const limit = queryLimit(this.limits().rangeQueryLimit);
    return this.queued(sessionId, async session => {
      const active = await this.active(sessionId, session);
      const archive = await this.archive(sessionId, session);
      const next = readInOrder(archive, active, archive.search(fromTs), active.search(fromTs));
      const rows: Row[] = [];
      while (rows.length < limit) {
        const row = next();
        if (!row || row.ts > toTs) break;
        rows.push(row);
      }
      return readRows(rows);
    });
  }

  getRecentMessagesAcrossSessions(query: RecentMessagesAcrossSessionsQuery) {
    return this.track(async () => {
      const limit = Math.min(query.limit, queryLimit(this.limits().crossSessionMaxLimit));
      const { roles, excludeKinds, sinceTs } = query;
      // excludeKinds 排除这些 kind 的，没有 kind 的不排除：与另几家后端一致
      const matches = (m: Stored) =>
        roles.includes(m.role) && !(m.kind !== undefined && excludeKinds?.includes(m.kind));
      // 会话就是 messages/ 下的活跃文件
      const excluded = new Set(query.excludeSessionIds);
      const ids = (await this.activeIds()).filter(id => !excluded.has(id));
      const found = await Promise.all(
        ids.map(sessionId =>
          this.queued(sessionId, async session => {
            // 从末尾往前、不早于 sinceTs 的没归档的里，每个会话至多取 limit 条：合起来最近的 limit 条不会更多地出自一个会话
            const index = await this.active(sessionId, session);
            const from = typeof sinceTs === 'number' ? index.search(sinceTs) : 0;
            const picked = await scanBack(index, { from, chunk: limit, limit }, matches, row => !row.archived);
            return picked.map(({ message }) => ({ sessionId, message }));
          }),
        ),
      );
      // 新的在前取 limit 条，交回时按时间升序
      return found
        .flat()
        .sort((a, b) => b.message.timestamp - a.message.timestamp)
        .slice(0, limit)
        .reverse();
    });
  }

  searchMessages(query: MessageSearchQuery) {
    return this.track(async () => {
      const { sessionIds, sinceTs = -Infinity, untilTs = Infinity, limit } = query;
      const matches = searchMatcher(query);
      const found: { sessionId: string; message: Stored }[] = [];
      // 一个个会话搜，不同时打开许多文件；按 id 排，不同会话同毫秒的先后才每次一样
      for (const sessionId of [...new Set(sessionIds)].sort()) {
        const messages = await this.queued(sessionId, async session => {
          // 两个文件各从末尾往前找够 limit 条就停，同 updateMessageContent
          const scan = async (index: LineIndex) => {
            const range = { from: index.search(sinceTs), chunk: SCAN_CHUNK, limit };
            const hits = await scanBack(index, range, matches, row => !row.control && row.ts <= untilTs);
            return hits.map(({ message }) => message).reverse();
          };
          const archived = await scan(await this.archive(sessionId, session));
          return merge(archived, await scan(await this.active(sessionId, session)), m => m.timestamp);
        });
        found.push(...last(messages, limit).map(message => ({ sessionId, message })));
      }
      return last(
        found.sort((a, b) => a.message.timestamp - b.message.timestamp),
        limit,
      );
    });
  }

  async updateMessageContent(sessionId: string, oldText: string, newText: string, recentLimit = 100): Promise<number> {
    // 从最新的往前数含 oldText 的（按字面、区分大小写），归档的也算；两段文字照存的规则（见 saveMessage）
    const [from, to] = storedValue([oldText, newText]);
    if (from === to) return 0;
    const hit = (m: Message) => m.content?.includes(from) === true;
    const replaced = (m: Stored): Stored => ({ ...m, content: replaceLiteral(m.content as string, from, to) });
    return this.queued(sessionId, async session => {
      const active = await this.active(sessionId, session);
      const archive = await this.archive(sessionId, session);
      // 两个文件各从末尾往前一批批读，找到 recentLimit 条就停：合起来最近的 recentLimit 条不会更多地出自一个文件
      const scan = async (index: LineIndex) =>
        (await scanBack(index, { chunk: SCAN_CHUNK, limit: recentLimit }, hit)).reverse();
      const fromArchive = await scan(archive);
      const fromActive = await scan(active);
      const chosen = last(
        merge(fromArchive, fromActive, ({ row }) => row.ts),
        recentLimit,
      );
      await this.rewriteBoth(
        session,
        active,
        archive,
        new Map(chosen.map(({ row, message }) => [row, { message: replaced(message), archived: row.archived }])),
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
    // 正文与元数据照存的规则（见 saveMessage），在调用时定下
    const stored = storedValue({ content, metadata });
    return this.queued(sessionId, async session => {
      const active = await this.active(sessionId, session);
      const archive = await this.archive(sessionId, session);
      const hits = atTimestamp(archive, active, timestamp);
      const old = await readRows(hits);
      await this.rewriteBoth(
        session,
        active,
        archive,
        new Map(hits.map((row, i) => [row, { message: { ...old[i], ...stored }, archived: row.archived }])),
      );
      return hits.length;
    });
  }

  async deleteMessagesByTimestamps(sessionId: string, timestamps: number[]): Promise<number> {
    const doomed = new Set(timestamps);
    return this.queued(sessionId, async session => {
      const active = await this.active(sessionId, session);
      const archive = await this.archive(sessionId, session);
      const hits = [...doomed].flatMap(ts => atTimestamp(archive, active, ts));
      await this.rewriteBoth(session, active, archive, new Map(hits.map(row => [row, undefined])));
      return hits.length;
    });
  }

  // ----- 结构化元数据 -----

  /** 这一条的文件内容，在它的队里读；文件不在时为 undefined */
  private readMetadataFile(file: string): Promise<Buffer | undefined> {
    return serial(file, () => ifPresent(readFile(file)));
  }

  async saveMetadata(namespace: string, key: string, data: Record<string, unknown>): Promise<void> {
    await this.commitMetadata([{ op: 'put', namespace, key, data }]);
  }

  async getMetadata(namespace: string, key: string): Promise<Record<string, unknown> | undefined> {
    const file = this.metadataFile(namespace, key);
    const text = await this.readMetadataFile(file);
    if (text === undefined) return undefined;
    // 读不出的条目（手改或损坏）报错点名：当作没有的话，调用方随后的保存会把这一条盖掉
    return entryOf(text, { namespace, key, file }).data;
  }

  listMetadata(namespace: string) {
    return this.track(async () => {
      // 读不出的条目跳过并点名，不让整个命名空间读失败；各插件整体清空命名空间时经 listMetadataKeys 列键，这些条目照样删掉。
      // 列出之后被删掉的不算
      const read = await Promise.all(
        (await this.readMetadataKeys(namespace)).map(async key => {
          const file = this.metadataFile(namespace, key);
          const text = await this.readMetadataFile(file);
          if (text === undefined) return undefined;
          try {
            return { key, ...entryOf(text, { namespace, key, file }) };
          } catch (err) {
            this.logger.warn(`${toSource(textOf(err))}，已跳过`);
            return undefined;
          }
        }),
      );
      // readMetadataKeys 已按键升序排列
      return read.filter(entry => entry !== undefined);
    });
  }

  listMetadataKeys(namespace: string) {
    return this.track(() => this.readMetadataKeys(namespace));
  }

  private async readMetadataKeys(namespace: string): Promise<string[]> {
    // 命名空间的目录下由键转义出来的 .json：临时文件、手放进来的别的文件不算
    return (await namesIn(this.metadataDir(namespace), '.json')).sort();
  }

  listMetadataNamespaces() {
    return this.track(async () => {
      // metadata/ 下由命名空间转义出来的目录，只列有条目的
      const namespaces: string[] = [];
      for (const dirent of (await ifPresent(readdir(join(this.dir, 'metadata'), { withFileTypes: true }))) ?? []) {
        const ns = dirent.isDirectory() ? idOf(dirent.name) : undefined;
        if (ns !== undefined && (await namesIn(this.metadataDir(ns), '.json')).length > 0) namespaces.push(ns);
      }
      return namespaces;
    });
  }

  async deleteMetadata(namespace: string, key: string): Promise<void> {
    await this.commitMetadata([{ op: 'del', namespace, key }]);
  }

  readonly pending = new Set<Promise<unknown>>();
  private async track<T>(run: () => Promise<T>) {
    const work = run();
    this.pending.add(work);
    try {
      return await work;
    } finally {
      this.pending.delete(work);
    }
  }
  commitMetadata(ops: readonly MetadataOp[]) {
    return this.track(async () => {
      // 先把整批写成各条的文件内容：不可序列化的让整批不生效、一个文件都不动；值也在调用时定下（写入排在队里）
      const now = Date.now();
      const writes = ops.map(op => ({
        file: this.metadataFile(op.namespace, op.key),
        content:
          op.op === 'put'
            ? `${JSON.stringify({ data: storedValue(op.data), updatedAt: op.updatedAt ?? now }, null, 2)}\n`
            : undefined,
      }));
      // 按次序一条条写，各在这一条的队里：出错即停，之前的已写，出错的与之后的不动。删掉不存在的不建文件
      for (const { file, content } of writes) {
        await serial(file, async () => {
          if (content === undefined) await rm(file, { force: true });
          else await replaceFile(file, content);
        });
      }
    });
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
    /** 写了 live 的配置（改了当场生效）从这里现读：宿主配置文档里本实例的那一段 */
    document: optional(ownHostConfig),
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
      await Promise.allSettled([...service.pending, ...queues.values()]);
    });

    const service = new FilesMemoryService(dir, {
      limits: liveConfig(configSchema, caps),
      logger: caps.logger.use,
    });
    // 低于 sqlite 的 10 与 mongodb 的 5，高于 inmemory 的 -100：记忆后端同一时间只启用一个，与 sqlite 同时启用时选中 sqlite
    caps.provide.use(memory, service, { priority: 1 });
    caps.logger.use.info(`文件记忆已就绪: ${dir}`);
  },
});
