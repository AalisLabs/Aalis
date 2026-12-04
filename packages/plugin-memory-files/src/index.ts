// biome-ignore lint/style/noRestrictedImports: 新消息在文件末尾追加一行，改动先写同目录的临时文件再换上，存储服务没有追加写；位置向存储服务要
import { mkdir, open, readdir, readFile, rename, rm, writeFile } from 'node:fs/promises';
import { dirname, join } from 'node:path';
import { type MemoryService, type MetadataEntry, type MetadataOp, memory } from '@aalis/api-memory';
import { storage, toStorageUri } from '@aalis/api-storage';
import { config, definePlugin, type Logger, lifecycle, logger, provide } from '@aalis/core';
import { defineConfig, parseConfig } from '@aalis/schema-config';
import { TextError, type TextRef, textOf } from '@aalis/schema-i18n';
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
    description: t('rangeQueryLimitDescription'),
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

/**
 * 本进程里各文件的队尾。同一个文件上的读、追加与重写按调用的先后一个接一个做：两次重写不互相覆盖，追加不落在被换掉的旧文件上，
 * 读不到写了一半的行。按路径排、放在模块上，同一个文件经哪个服务实例（如重载前后的两次激活）都排进同一队；落定时还是队尾的撤下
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

/** 先写同目录的临时文件再换上：中途出错或崩溃时原文件不动，不会只写一半。同一个文件的写在队里一个接一个，临时文件名不撞 */
async function replaceFile(file: string, text: string): Promise<void> {
  await mkdir(dirname(file), { recursive: true });
  const tmp = `${file}.tmp`;
  await writeFile(tmp, text);
  await rename(tmp, file);
}

/** 在文件末尾追加一行；文件不以换行结尾（手改时删掉了末尾的换行）时先补一个，新的一行不接在上一行后面 */
async function appendLine(file: string, line: string): Promise<void> {
  await mkdir(dirname(file), { recursive: true });
  const handle = await open(file, 'a+');
  try {
    const { size } = await handle.stat();
    const last = new Uint8Array([0x0a]);
    if (size > 0) await handle.read(last, 0, 1, size - 1);
    await handle.appendFile(last[0] === 0x0a ? line : `\n${line}`);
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

// ===== 消息：每个会话一个 messages/<文件名>.jsonl，一行一条 =====

/** 存下的消息都有时间戳：没给的写入时补上 */
type Stored = Message & { timestamp: number };

/** 消息文件里的一行：一条消息与它归档了没有 */
interface Entry {
  message: Stored;
  archived: boolean;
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

/** 消息文件里的全部消息（含归档），按时间升序、同毫秒按文件里的先后（即写入序）；空行跳过，文件不在时为空 */
async function readMessages(file: string): Promise<Entry[]> {
  const text = (await ifPresent(readFile(file, 'utf8'))) ?? '';
  const entries: Entry[] = [];
  for (const [i, line] of text.split('\n').entries()) {
    if (line.trim()) entries.push(parseLine(line, file, i + 1));
  }
  // sort 是稳定的，同毫秒的保持文件里的先后
  return entries.sort((a, b) => a.message.timestamp - b.message.timestamp);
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
  /** 存放位置的本机目录：消息在 messages/ 下，元数据在 metadata/ 下 */
  private readonly dir: string;
  private readonly rangeQueryLimit: number;
  /** listMetadata 跳过读不出的条目时由它点名 */
  private readonly logger: Pick<Logger, 'warn'>;

  constructor(dir: string, opts: { rangeQueryLimit: number; logger: Pick<Logger, 'warn'> }) {
    this.dir = dir;
    this.rangeQueryLimit = Math.max(1, opts.rangeQueryLimit);
    this.logger = opts.logger;
  }

  private messagesFile(sessionId: string): string {
    return join(this.dir, 'messages', `${fileName(sessionId)}.jsonl`);
  }

  private metadataFile(namespace: string): string {
    return join(this.dir, 'metadata', `${fileName(namespace)}.json`);
  }

  /** 这个会话的全部消息（含归档），在队里读 */
  private read(sessionId: string): Promise<Entry[]> {
    const file = this.messagesFile(sessionId);
    return serial(file, () => readMessages(file));
  }

  /** 这个会话的活跃（未归档）消息 */
  private async active(sessionId: string): Promise<Stored[]> {
    return (await this.read(sessionId)).flatMap(e => (e.archived ? [] : [e.message]));
  }

  /** 在队里读出这个会话的全部消息交给 change，它交回要写下的各条与改到的条数；改到了才重写整个文件。返回改到的条数 */
  private modify(
    sessionId: string,
    change: (entries: Entry[]) => { entries: Entry[]; count: number },
  ): Promise<number> {
    const file = this.messagesFile(sessionId);
    return serial(file, async () => {
      const { entries, count } = change(await readMessages(file));
      if (count > 0) await replaceFile(file, entries.map(toLine).join(''));
      return count;
    });
  }

  /** 这个命名空间的各条，在队里读 */
  private records(namespace: string): Promise<Map<string, unknown>> {
    const file = this.metadataFile(namespace);
    return serial(file, () => readRecords(file));
  }

  async saveMessage(sessionId: string, message: Message): Promise<void> {
    // 这一行在调用时定下：写入排在队里，调用方之后改这个对象不影响存下的
    const line = toLine({ message: { ...message, timestamp: message.timestamp ?? Date.now() }, archived: false });
    const file = this.messagesFile(sessionId);
    await serial(file, () => appendLine(file, line));
  }

  async getHistory(sessionId: string, limit = 50): Promise<Message[]> {
    // 条数为 0 时为空，不带最后一条对话消息之后的标记
    if (limit === 0) return [];
    // 只数对话消息：第 limit+1 新的那条之后的全部，夹在其间的事件标记一并带回；没有这一条（不超过 limit 条）时是全部
    const active = await this.active(sessionId);
    const said = active.flatMap((m, i) => (CONTROL_KINDS.includes(m.kind ?? '') ? [] : [i]));
    const before = said[said.length - limit - 1];
    return active.slice(before === undefined ? 0 : before + 1);
  }

  async countHistory(sessionId: string): Promise<number> {
    return (await this.active(sessionId)).filter(m => !CONTROL_KINDS.includes(m.kind ?? '')).length;
  }

  async clearSession(sessionId: string): Promise<void> {
    const file = this.messagesFile(sessionId);
    await serial(file, () => rm(file, { force: true }));
  }

  /** 只删各会话的消息文件（含归档）；元数据由归属插件经 memory:clear 自行清理（见 api-memory 的 clearAll 契约） */
  async clearAll(): Promise<void> {
    const dir = join(this.dir, 'messages');
    // 只删消息文件：同目录的临时文件属于在途的重写，删掉它那次换上就失败
    const files = ((await ifPresent(readdir(dir))) ?? [])
      .filter(name => name.endsWith('.jsonl'))
      .map(n => join(dir, n));
    await Promise.all(files.map(file => serial(file, () => rm(file, { force: true }))));
  }

  async archiveSpan(sessionId: string, { count, keep }: { count: number; keep: readonly number[] }): Promise<number> {
    const kept = new Set(keep);
    return this.modify(sessionId, entries => {
      // 与 getHistory 同序数位置：时间，同毫秒按写入序；事件标记也占位置
      const span = entries
        .filter(e => !e.archived)
        .slice(0, count)
        .filter((_, i) => !kept.has(i));
      for (const entry of span) entry.archived = true;
      return { entries, count: span.length };
    });
  }

  async getFullHistory(sessionId: string, limit = 200): Promise<Message[]> {
    const entries = await this.read(sessionId);
    // 最近 limit 条：为 0 时为空（slice(-0) 是全部），为 Infinity 时为全部
    return entries.slice(Math.max(0, entries.length - limit)).map(e => e.message);
  }

  async getMessagesBySessionRange(
    sessionId: string,
    fromTs: number,
    toTs: number,
    roles?: Array<Message['role']>,
    excludeKinds?: string[],
  ): Promise<Message[]> {
    // kind 缺省的不被 excludeKinds 排除，与另几家后端一致
    return (await this.read(sessionId))
      .map(e => e.message)
      .filter(
        m =>
          m.timestamp >= fromTs &&
          m.timestamp <= toTs &&
          (!roles?.length || roles.includes(m.role)) &&
          !(m.kind && excludeKinds?.includes(m.kind)),
      )
      .slice(0, this.rangeQueryLimit);
  }

  async updateMessageContent(sessionId: string, oldText: string, newText: string, recentLimit = 100): Promise<number> {
    return this.modify(sessionId, entries => {
      // 从最新的往前数含 oldText 的（按字面、区分大小写），归档的也算
      let count = 0;
      for (let i = entries.length - 1; i >= 0 && count < recentLimit; i--) {
        const { content } = entries[i].message;
        if (!content?.includes(oldText)) continue;
        entries[i].message = { ...entries[i].message, content: content.replaceAll(oldText, newText) };
        count++;
      }
      return { entries, count };
    });
  }

  async replaceMessageAt(
    sessionId: string,
    timestamp: number,
    content: string,
    metadata: Record<string, unknown>,
  ): Promise<number> {
    return this.modify(sessionId, entries => {
      let count = 0;
      for (const entry of entries) {
        if (entry.message.timestamp !== timestamp) continue;
        entry.message = { ...entry.message, content, metadata };
        count++;
      }
      return { entries, count };
    });
  }

  async deleteMessagesByTimestamps(sessionId: string, timestamps: number[]): Promise<number> {
    const doomed = new Set(timestamps);
    return this.modify(sessionId, entries => {
      const kept = entries.filter(e => !doomed.has(e.message.timestamp));
      return { entries: kept, count: entries.length - kept.length };
    });
  }

  // ----- 结构化元数据 -----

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

    const service = new FilesMemoryService(dir, { rangeQueryLimit: cfg.rangeQueryLimit, logger: caps.logger.use });
    // 低于 sqlite 的 10 与 mongodb 的 5，高于 inmemory 的 -100：记忆后端同一时间只启用一个，与 sqlite 同时启用时选中 sqlite
    caps.provide.use(memory, service, { priority: 1 });
    caps.logger.use.info(`文件记忆已就绪: ${dir}`);
  },
});
