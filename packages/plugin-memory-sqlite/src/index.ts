import { statSync } from 'node:fs';
import { dirname } from 'node:path';
import type { DatabaseSync, SQLInputValue, StatementSync } from 'node:sqlite';
import {
  type ArchiveVerifier,
  type HistoryEntry,
  inJson,
  isRecord,
  isStoredMessage,
  type MemoryService,
  type MessageSearchQuery,
  type MetadataEntry,
  type MetadataOp,
  memory,
  queryLimit,
  type RecentMessageRecord,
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
  type LifecycleCap,
  type Logger,
  lifecycle,
  liveConfig,
  logger,
  optional,
  ownHostConfig,
  provide,
} from '@aalis/core';
import { configError, defineConfig, type LiveConfigOf, parseConfig, parseInstanceId } from '@aalis/schema-config';
import { TextError, textOf } from '@aalis/schema-i18n';
import { CONTROL_KINDS, type Message, WellKnownMetadataKeys } from '@aalis/schema-message';
import { t } from './texts.js';

/** 配置的 path 归一为 storage URI；留空按实例派生：主实例 data:/aalis.db，`name:b` 实例 data:/aalis-b.db */
function toUri(input: string, instanceId: string): string {
  const s = input.trim();
  if (s) return toStorageUri(s);
  const { suffix } = parseInstanceId(instanceId);
  return suffix ? `data:/aalis-${suffix}.db` : 'data:/aalis.db';
}

/**
 * 本进程里各数据库文件由哪次激活打开，键是文件身份（设备号 + inode）：大小写不同的路径、硬链接都指向同一个文件，
 * 按路径字符串认不出来。两个实例开同一个库会共写同一份消息与元数据，后激活的那个以配置错误失败；
 * 激活关闭时撤下自己的登记。
 */
const openedBy = new Map<string, { lifecycle: LifecycleCap; path: string }>();

/**
 * 在一个事务里执行 fn：正常返回即提交，抛错则回滚并原样抛出。库满、I/O 出错时 SQLite 会自行撤销整个事务，
 * 这时已没有进行中的事务，不再回滚，免得「没有进行中的事务」盖掉原错误。
 */
function inTransaction<T>(db: DatabaseSync, fn: () => T): T {
  db.exec('BEGIN');
  try {
    const result = fn();
    db.exec('COMMIT');
    return result;
  } catch (err) {
    if (db.isTransaction) db.exec('ROLLBACK');
    throw err;
  }
}

/** 毫秒时间戳写成元数据 updatedAt 列的格式：与 datetime('now','subsec') 相同，UTC、带毫秒（如 2026-08-01 03:04:05.123） */
const sqliteTime = (ms: number) => new Date(ms).toISOString().slice(0, 23).replace('T', ' ');

/** 写一条元数据：updatedAt 绑 null 时记此刻，绑 sqliteTime 写成的时刻时照它记 */
const PUT_METADATA = `
  INSERT INTO metadata (namespace, key, data, updatedAt) VALUES (?, ?, ?, COALESCE(?, datetime('now','subsec')))
  ON CONFLICT(namespace, key) DO UPDATE SET data = excluded.data, updatedAt = excluded.updatedAt
`;

const MESSAGE_COLUMNS =
  'role, kind, content, toolCalls, toolCallId, name, timestamp, reasoningContent, metadata, segments';

/** 插入一条消息，绑定的次序见 SQLiteMemoryService.insert */
const INSERT_MESSAGE = `
  INSERT INTO messages
    (sessionId, ${MESSAGE_COLUMNS}, archived)
  VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?)
`;

/** LIMIT 绑不了 Infinity，取负数即不限条数 */
const sqlLimit = (limit: number) => (limit === Infinity ? -1 : limit);

/** kind 不在 kinds 里（kind 为 NULL 不被排除，与 MongoDB $nin 一致的保守语义）；占位符按 kinds 依次绑定 */
const kindNotIn = (kinds: readonly string[]) => `(kind IS NULL OR kind NOT IN (${kinds.map(() => '?').join(',')}))`;

/** 对话消息：kind 不属于 CONTROL_KINDS；占位符按 CONTROL_KINDS 依次绑定 */
const SAID = kindNotIn(CONTROL_KINDS);

const configSchema = defineConfig({
  path: {
    type: 'string',
    label: t('pathLabel'),
    default: '',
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

// ===== SQLite MemoryService 实现 =====

/** 交回此刻的两个条数上限：每次查询开头读一次，配置改了，下一次查询就用新值 */
type Limits = () => LiveConfigOf<typeof configSchema>;

export class SQLiteMemoryService implements MemoryService {
  private db: DatabaseSync;
  private readonly limits: Limits;
  /** listMetadata 跳过读不出的行时由它点名 */
  private readonly logger: Pick<Logger, 'warn'>;

  constructor(db: DatabaseSync, opts: { limits: Limits; logger: Pick<Logger, 'warn'> }) {
    this.db = db;
    this.logger = opts.logger;
    this.limits = opts.limits;

    // 创建表（如果不存在）
    this.db.exec(`
      CREATE TABLE IF NOT EXISTS messages (
        id INTEGER PRIMARY KEY AUTOINCREMENT,
        sessionId TEXT NOT NULL,
        role TEXT NOT NULL,
        kind TEXT,
        content TEXT,
        reasoningContent TEXT,
        toolCalls TEXT,
        toolCallId TEXT,
        name TEXT,
        timestamp INTEGER NOT NULL,
        archived INTEGER NOT NULL DEFAULT 0,
        metadata TEXT,
        segments TEXT
      );
      CREATE INDEX IF NOT EXISTS idx_messages_session
        ON messages(sessionId, timestamp);
      CREATE INDEX IF NOT EXISTS idx_messages_recent
        ON messages(archived, timestamp);

      CREATE TABLE IF NOT EXISTS metadata (
        namespace TEXT NOT NULL,
        key TEXT NOT NULL,
        data TEXT NOT NULL,
        updatedAt TEXT NOT NULL DEFAULT (datetime('now','subsec')),
        PRIMARY KEY (namespace, key)
      );
    `);
  }

  private static parseMetadata(raw: string): unknown {
    try {
      return JSON.parse(raw);
    } catch {
      return undefined;
    }
  }

  /** 统一的 row → Message 映射（包含 kind）。 */
  private static rowToMessage(row: {
    role: string;
    kind?: string | null;
    content: string | null;
    toolCalls: string | null;
    toolCallId: string | null;
    name: string | null;
    timestamp: number;
    reasoningContent: string | null;
    metadata: string | null;
    segments: string | null;
  }): Message {
    const unreadable = () => t('messageUnreadable', { timestamp: row.timestamp });
    const parse = (raw: string | null): unknown => {
      try {
        return raw === null ? undefined : JSON.parse(raw);
      } catch (cause) {
        throw new TextError(unreadable(), { cause });
      }
    };
    const message = {
      role: row.role,
      kind: row.kind ?? undefined,
      content: row.content,
      toolCalls: parse(row.toolCalls),
      toolCallId: row.toolCallId ?? undefined,
      name: row.name ?? undefined,
      timestamp: row.timestamp,
      reasoningContent: row.reasoningContent ?? undefined,
      segments: parse(row.segments),
      metadata: parse(row.metadata),
    };
    if (!isStoredMessage(message)) throw new TextError(unreadable());
    return message;
  }

  /**
   * 用 INSERT_MESSAGE 编译出的语句插入一条消息（已是 storedMessage 存的样子）；没有的字段存 NULL：node:sqlite 拒绝绑定
   * undefined
   */
  private static insert(
    statement: StatementSync,
    sessionId: string,
    message: Message & { timestamp: number },
    archived: boolean,
  ): void {
    statement.run(
      sessionId,
      message.role,
      message.kind ?? null,
      message.content,
      message.toolCalls ? JSON.stringify(message.toolCalls) : null,
      message.toolCallId ?? null,
      message.name ?? null,
      message.timestamp,
      message.reasoningContent ?? null,
      message.metadata ? JSON.stringify(message.metadata) : null,
      message.segments ? JSON.stringify(message.segments) : null,
      archived ? 1 : 0,
    );
  }

  async saveMessage(sessionId: string, message: Message): Promise<void> {
    SQLiteMemoryService.insert(this.db.prepare(INSERT_MESSAGE), sessionId, storedMessage(message), false);
  }

  async appendEntries(sessionId: string, entries: readonly HistoryEntry[]): Promise<void> {
    // 一个事务，全成或全不成；id 自增，同毫秒的读回时就是给的先后。一批只编译一次语句
    const stored = storedEntries(entries);
    const statement = this.db.prepare(INSERT_MESSAGE);
    inTransaction(this.db, () => {
      for (const { message, archived } of stored) SQLiteMemoryService.insert(statement, sessionId, message, archived);
    });
  }

  async readEntries(sessionId: string, { after, limit }: { after?: number; limit: number }): Promise<HistoryEntry[]> {
    const later = after === undefined ? '' : ' AND timestamp > ?';
    const params: SQLInputValue[] = after === undefined ? [sessionId] : [sessionId, after];
    // 第 limit 条的时间戳：读到它那一毫秒的整组为止；不够 limit 条时读完
    const edge = this.db
      .prepare(`SELECT timestamp FROM messages WHERE sessionId = ?${later} ORDER BY timestamp LIMIT 1 OFFSET ?`)
      .get(...params, limit - 1) as { timestamp: number } | undefined;
    const rows = this.db
      .prepare(`
        SELECT ${MESSAGE_COLUMNS}, archived
        FROM messages WHERE sessionId = ?${later}${edge ? ' AND timestamp <= ?' : ''}
        ORDER BY timestamp ASC, id ASC
      `)
      .all(...params, ...(edge ? [edge.timestamp] : [])) as Array<
      Parameters<typeof SQLiteMemoryService.rowToMessage>[0] & { archived: number }
    >;
    return rows.map(row => ({ message: SQLiteMemoryService.rowToMessage(row), archived: row.archived !== 0 }));
  }

  async listSessions(): Promise<string[]> {
    const rows = this.db.prepare('SELECT DISTINCT sessionId FROM messages').all() as Array<{ sessionId: string }>;
    return rows.map(row => row.sessionId);
  }

  async getHistory(sessionId: string, limit = 50): Promise<Message[]> {
    // 条数为 0 时为空，不带最后一条对话消息之后的标记
    if (limit === 0) return [];
    // 只数对话消息：读出第 limit+1 新的那条对话消息之后的全部，夹在其间的标记一并带回；没有这一条（不超过 limit 条）时是全部。
    // 同毫秒按自增 id 保持写入顺序。工具结果排到调用之前时，groupToolCalls 会判为孤立结果和
    // 不完整调用组，加载历史时两者都会被跳过。
    const before =
      limit === Infinity
        ? undefined
        : (this.db
            .prepare(
              `SELECT timestamp, id FROM messages WHERE sessionId = ? AND archived = 0 AND ${SAID}
               ORDER BY timestamp DESC, id DESC LIMIT 1 OFFSET ?`,
            )
            .get(sessionId, ...CONTROL_KINDS, limit) as { timestamp: number; id: number } | undefined);
    const stmt = this.db.prepare(`
      SELECT ${MESSAGE_COLUMNS}
      FROM messages
      WHERE sessionId = ? AND archived = 0${before ? ' AND (timestamp, id) > (?, ?)' : ''}
      ORDER BY timestamp ASC, id ASC
    `);
    const rows = stmt.all(sessionId, ...(before ? [before.timestamp, before.id] : [])) as Array<
      Parameters<typeof SQLiteMemoryService.rowToMessage>[0]
    >;
    return rows.map(SQLiteMemoryService.rowToMessage);
  }

  async countHistory(sessionId: string): Promise<number> {
    const stmt = this.db.prepare(`SELECT COUNT(*) AS n FROM messages WHERE sessionId = ? AND archived = 0 AND ${SAID}`);
    return (stmt.get(sessionId, ...CONTROL_KINDS) as { n: number }).n;
  }

  async clearSession(sessionId: string): Promise<void> {
    const stmt = this.db.prepare('DELETE FROM messages WHERE sessionId = ?');
    stmt.run(sessionId);
  }

  async getMessagesBySessionRange(sessionId: string, fromTs: number, toTs: number): Promise<Message[]> {
    const stmt = this.db.prepare(`SELECT ${MESSAGE_COLUMNS}
               FROM messages
               WHERE sessionId = ? AND timestamp BETWEEN ? AND ?
               ORDER BY timestamp ASC, id ASC LIMIT ?`);
    const rows = stmt.all(sessionId, fromTs, toTs, queryLimit(this.limits().rangeQueryLimit)) as Array<
      Parameters<typeof SQLiteMemoryService.rowToMessage>[0]
    >;
    return rows.map(SQLiteMemoryService.rowToMessage);
  }

  async getRecentMessagesAcrossSessions(query: RecentMessagesAcrossSessionsQuery): Promise<RecentMessageRecord[]> {
    const { roles } = query;
    let sql = `SELECT sessionId, ${MESSAGE_COLUMNS}
               FROM messages
               WHERE archived = 0
                 AND role IN (${roles.map(() => '?').join(',')})`;
    const params: SQLInputValue[] = [...roles];
    if (query.excludeKinds && query.excludeKinds.length > 0) {
      sql += ` AND ${kindNotIn(query.excludeKinds)}`;
      params.push(...query.excludeKinds);
    }
    if (typeof query.sinceTs === 'number') {
      sql += ' AND timestamp >= ?';
      params.push(query.sinceTs);
    }
    if (query.excludeSessionIds?.length) {
      sql += ' AND sessionId NOT IN (SELECT value FROM json_each(?))';
      params.push(JSON.stringify(query.excludeSessionIds));
    }
    sql += ' ORDER BY timestamp DESC, id DESC LIMIT ?';
    const rows = this.db
      .prepare(sql)
      .all(...params, Math.min(query.limit, queryLimit(this.limits().crossSessionMaxLimit))) as Array<
      Parameters<typeof SQLiteMemoryService.rowToMessage>[0] & { sessionId: string }
    >;
    return rows.reverse().map(row => ({ sessionId: row.sessionId, message: SQLiteMemoryService.rowToMessage(row) }));
  }

  async searchMessages(query: MessageSearchQuery): Promise<RecentMessageRecord[]> {
    const { text, roles, speaker, sinceTs = -Infinity, untilTs = Infinity } = query;
    const matches = searchMatcher(query);
    const columns = MESSAGE_COLUMNS.split(', ');
    this.db.function('message_matches', { varargs: true }, (...values) => {
      const row = Object.fromEntries(columns.map((column, i) => [column, values[i]]));
      return Number(
        matches(SQLiteMemoryService.rowToMessage(row as Parameters<typeof SQLiteMemoryService.rowToMessage>[0])),
      );
    });
    // 先在库里粗筛，过了的才由 message_matches 认：它要把一行整个解析出来。CASE 定住这个先后，用 AND 连着时谁先算由 SQLite 定
    let rough = 'TRUE';
    const params: SQLInputValue[] = [JSON.stringify(query.sessionIds), sinceTs, untilTs, ...CONTROL_KINDS];
    if (roles) {
      rough += ' AND role IN (SELECT value FROM json_each(?))';
      params.push(JSON.stringify(roles));
    }
    if (speaker !== undefined) {
      rough += ` AND (json_extract(metadata, '$.${WellKnownMetadataKeys.UserId}') = ?
                 OR instr(json_extract(metadata, '$.${WellKnownMetadataKeys.SenderLabel}'), ?) > 0)`;
      params.push(speaker, speaker);
    }
    if (text !== undefined) {
      // instr 按字面找；lower 只改英文字母。可见正文同 visibleText，工具调用的参数是串在 JSON 里的 JSON 串，取出来按各种写法找
      rough += ` AND (instr(lower(coalesce(json_extract(metadata, '$.${WellKnownMetadataKeys.VisibleContent}'), content)), lower(?)) > 0
                 OR EXISTS (SELECT 1 FROM json_each(toolCalls) AS call, json_each(?) AS form
                            WHERE instr(lower(json_extract(call.value, '$.function.arguments')), lower(form.value)) > 0))`;
      params.push(text, JSON.stringify(inJson(text)));
    }
    const rows = this.db
      .prepare(
        `SELECT sessionId, ${MESSAGE_COLUMNS}
         FROM messages
         WHERE sessionId IN (SELECT value FROM json_each(?)) AND timestamp BETWEEN ? AND ? AND ${SAID}
           AND CASE WHEN ${rough} THEN message_matches(${MESSAGE_COLUMNS}) END
         ORDER BY timestamp DESC, id DESC LIMIT ?`,
      )
      .all(...params, sqlLimit(query.limit)) as Array<
      Parameters<typeof SQLiteMemoryService.rowToMessage>[0] & { sessionId: string }
    >;
    return rows.reverse().map(row => ({ sessionId: row.sessionId, message: SQLiteMemoryService.rowToMessage(row) }));
  }

  async archiveSpan(
    sessionId: string,
    { count, keep }: { count: number; keep: readonly number[] },
    verify?: ArchiveVerifier,
  ): Promise<number> {
    return inTransaction(this.db, () => {
      const rows = this.db
        .prepare(
          `SELECT id${verify ? `, ${MESSAGE_COLUMNS}` : ''} FROM messages WHERE sessionId=? AND archived=0 ORDER BY timestamp,id LIMIT ?`,
        )
        .all(sessionId, sqlLimit(count)) as Array<
        Parameters<typeof SQLiteMemoryService.rowToMessage>[0] & { id: number }
      >;
      verify?.(rows.map(SQLiteMemoryService.rowToMessage));
      const kept = new Set(keep);
      const ids = rows.filter((_, i) => !kept.has(i)).map(row => row.id);
      return Number(
        this.db
          .prepare('UPDATE messages SET archived=1 WHERE id IN (SELECT value FROM json_each(?))')
          .run(JSON.stringify(ids)).changes,
      );
    });
  }

  async restoreArchived(sessionId: string, { after, at }: { after: number; at: readonly number[] }): Promise<number> {
    return Number(
      this.db
        .prepare(
          `UPDATE messages SET archived=0 WHERE sessionId=? AND archived=1
           AND (timestamp>? OR timestamp IN (SELECT value FROM json_each(?)))`,
        )
        .run(sessionId, after, JSON.stringify(at)).changes,
    );
  }

  async getFullHistory(sessionId: string, limit = 200): Promise<Message[]> {
    // 同 getHistory：id 次键保证同毫秒消息按插入序稳定返回
    const stmt = this.db.prepare(`
      SELECT ${MESSAGE_COLUMNS}
      FROM (
        SELECT id, ${MESSAGE_COLUMNS}
        FROM messages
        WHERE sessionId = ?
        ORDER BY timestamp DESC, id DESC
        LIMIT ?
      ) sub ORDER BY timestamp ASC, id ASC
    `);
    const rows = stmt.all(sessionId, sqlLimit(limit)) as Array<Parameters<typeof SQLiteMemoryService.rowToMessage>[0]>;
    return rows.map(SQLiteMemoryService.rowToMessage);
  }

  /** 只清消息（含归档）；元数据由归属插件经 memory:clear 自行清理（见 api-memory 的 clearAll 契约） */
  async clearAll(): Promise<void> {
    this.db.exec('DELETE FROM messages');
  }

  // ----- 结构化元数据存储 -----

  async saveMetadata(namespace: string, key: string, data: Record<string, unknown>): Promise<void> {
    this.db.prepare(PUT_METADATA).run(namespace, key, JSON.stringify(storedValue(data)), null);
  }

  async getMetadata(namespace: string, key: string): Promise<Record<string, unknown> | undefined> {
    const stmt = this.db.prepare('SELECT data FROM metadata WHERE namespace = ? AND key = ?');
    const row = stmt.get(namespace, key) as { data: string } | undefined;
    if (!row) return undefined;
    // 读不出的行（手改或损坏）报错点名：当作没有的话，调用方随后的保存会把这一行盖掉
    const data: unknown = SQLiteMemoryService.parseMetadata(row.data);
    if (!isRecord(data)) throw new TextError(t('metadataUnreadable', { namespace, key }));
    return data;
  }

  async listMetadata(namespace: string): Promise<MetadataEntry[]> {
    // updatedAt 存的是 `datetime('now','subsec')` 的 UTC 文本（如 `2026-08-01 03:04:05`），无时区后缀。
    // 直接 Date.parse 会被当本地时间解析而偏移，故补 `Z` 明确按 UTC 读。
    const stmt = this.db.prepare('SELECT key, data, updatedAt FROM metadata WHERE namespace = ?');
    const rows = stmt.all(namespace) as Array<{ key: string; data: string; updatedAt: unknown }>;
    // 读不出的行（手改或损坏：不是 JSON 对象）跳过并点名键，不让整个命名空间读失败。代价是指向它们的关系边
    // 可能被当作悬空边清掉；各插件整体清空命名空间时经 listMetadataKeys 列键，这些行照样删掉。
    // 写入时间读不出（手改成别的文本或 BLOB）的行照常返回，updatedAt 记 0
    const entries: MetadataEntry[] = [];
    for (const row of rows) {
      const data: unknown = SQLiteMemoryService.parseMetadata(row.data);
      if (!isRecord(data)) {
        this.logger.warn(`元数据 ${namespace}/${row.key} 不是 JSON 对象，已跳过`);
        continue;
      }
      const updatedAt =
        typeof row.updatedAt === 'string' ? Date.parse(`${row.updatedAt.replace(' ', 'T')}Z`) : Number.NaN;
      entries.push({ key: row.key, data, updatedAt: Number.isFinite(updatedAt) ? updatedAt : 0 });
    }
    return entries;
  }

  async listMetadataKeys(namespace: string): Promise<string[]> {
    const rows = this.db.prepare('SELECT key FROM metadata WHERE namespace = ?').all(namespace) as Array<{
      key: string;
    }>;
    return rows.map(row => row.key);
  }

  async listMetadataNamespaces(): Promise<string[]> {
    const rows = this.db.prepare('SELECT DISTINCT namespace FROM metadata').all() as Array<{ namespace: string }>;
    return rows.map(row => row.namespace);
  }

  async commitMetadata(ops: readonly MetadataOp[]): Promise<void> {
    const put = this.db.prepare(PUT_METADATA);
    const del = this.db.prepare('DELETE FROM metadata WHERE namespace = ? AND key = ?');
    inTransaction(this.db, () => {
      for (const o of ops) {
        if (o.op === 'put') {
          put.run(
            o.namespace,
            o.key,
            JSON.stringify(storedValue(o.data)),
            o.updatedAt === undefined ? null : sqliteTime(o.updatedAt),
          );
        } else del.run(o.namespace, o.key);
      }
    });
  }

  async deleteMetadata(namespace: string, key: string): Promise<void> {
    const stmt = this.db.prepare('DELETE FROM metadata WHERE namespace = ? AND key = ?');
    stmt.run(namespace, key);
  }

  async updateMessageContent(sessionId: string, oldText: string, newText: string, recentLimit = 100): Promise<number> {
    // 两段文字照存的规则（见 saveMessage）
    const [from, to] = storedValue([oldText, newText]);
    // 含 oldText 的消息（含归档）里最近 N 条；instr 按字面、区分大小写，不像 LIKE 把 _ 与 % 当通配、不分大小写
    const findStmt = this.db.prepare(`
      SELECT id, content FROM messages
      WHERE sessionId = ? AND instr(content, ?) > 0
      ORDER BY timestamp DESC, id DESC
      LIMIT ?
    `);
    const rows = findStmt.all(sessionId, from, sqlLimit(recentLimit)) as Array<{
      id: number;
      content: string;
    }>;

    const updateStmt = this.db.prepare('UPDATE messages SET content = ? WHERE id = ?');
    let count = 0;
    for (const row of rows) {
      const updated = replaceLiteral(row.content, from, to);
      if (updated !== row.content) {
        updateStmt.run(updated, row.id);
        count++;
      }
    }
    return count;
  }

  async replaceMessageAt(
    sessionId: string,
    timestamp: number,
    content: string,
    metadata: Record<string, unknown>,
  ): Promise<number> {
    const stored = storedValue({ content, metadata });
    const stmt = this.db.prepare('UPDATE messages SET content = ?, metadata = ? WHERE sessionId = ? AND timestamp = ?');
    return Number(stmt.run(stored.content, JSON.stringify(stored.metadata), sessionId, timestamp).changes);
  }

  async deleteMessagesByTimestamps(sessionId: string, timestamps: number[]): Promise<number> {
    const stmt = this.db.prepare(
      'DELETE FROM messages WHERE sessionId = ? AND timestamp IN (SELECT value FROM json_each(?))',
    );
    return Number(stmt.run(sessionId, JSON.stringify(timestamps)).changes);
  }

  close(): void {
    this.db.close();
  }
}

// ===== 插件入口 =====

export default definePlugin({
  name: '@aalis/plugin-memory-sqlite',
  displayName: t('displayName'),
  subsystem: 'memory',
  reusable: true,
  configSchema,
  uses: {
    /** 数据库文件的位置由 storage 根解析（URI → 本地路径），没有它就无从开库 */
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
    // 解析数据库路径：storage URI → 本地路径
    const gateway = caps.storage.use;
    const dbUri = toUri(cfg.path, caps.lifecycle.use.id);
    let dbPath: string;
    try {
      dbPath = await gateway.resolveLocalPath(dbUri, 'write');
    } catch (err) {
      throw new TextError(t('pathUnresolvable', { uri: dbUri, error: textOf(err) }), { cause: err });
    }

    caps.logger.use.info(`正在打开 SQLite 数据库: ${dbPath}`);

    // 经 process.getBuiltinModule 取 node:sqlite：插件源码也在 vitest 里加载，而 vitest 解析不了静态的 `import 'node:sqlite'`。
    // 取不到 process.getBuiltinModule 或 node:sqlite，或 node:sqlite 缺本插件要用的接口（22.16 之前、23.x）时，都按 Node 太旧报错
    const tooOld = t('nodeTooOld', { version: process.version });
    const sqlite = process.getBuiltinModule?.('node:sqlite');
    if (!sqlite) throw new TextError(tooOld);
    let db: DatabaseSync;
    try {
      // 遇锁（别的进程正写这个库）最多等 5 秒再报 SQLITE_BUSY
      db = new sqlite.DatabaseSync(dbPath, { timeout: 5000 });
    } catch (err) {
      throw new TextError(t('openFailedDir', { dir: dirname(dbPath), error: textOf(err) }), { cause: err });
    }

    // 开库之后任何一步失败（接口不全、取文件身份、撞库、设 WAL、建表、发布服务），都先关掉刚开的句柄再抛
    try {
      // 连接上没有 isTransaction 时也不认 timeout 选项：事务出错时回滚不了，遇锁也不等待
      if (typeof db.isTransaction !== 'boolean') throw new TextError(tooOld);
      // 文件身份要等开库建出文件后才取得到。开库、取身份、查占用之间没有 await，两个并发激活不会交错；
      // 文件系统不提供 inode（ino 为 0）时退回按路径认
      const { dev, ino } = statSync(dbPath, { bigint: true });
      const fileKey = ino === 0n ? dbPath : `${dev}:${ino}`;
      const holder = openedBy.get(fileKey);
      if (holder && holder.lifecycle.id !== caps.lifecycle.use.id) {
        const clash = { path: dbPath, holder: holder.lifecycle.id, instance: caps.lifecycle.use.id };
        throw configError(
          holder.path === dbPath ? t('sharedDb', clash) : t('sharedDbVia', { ...clash, via: holder.path }),
        );
      }
      openedBy.set(fileKey, { lifecycle: caps.lifecycle.use, path: dbPath });
      caps.lifecycle.use.onDispose(() => {
        if (openedBy.get(fileKey)?.lifecycle === caps.lifecycle.use) openedBy.delete(fileKey);
      });

      try {
        // WAL 让读写互不阻塞；WAL 下的 NORMAL 同步只在检查点刷盘，系统崩溃或断电可能丢掉最后几次提交，库本身不会损坏
        db.exec('PRAGMA journal_mode = WAL; PRAGMA synchronous = NORMAL');

        const service = new SQLiteMemoryService(db, {
          limits: liveConfig(configSchema, caps),
          logger: caps.logger.use,
        });

        caps.provide.use(memory, service, {
          priority: 10,
        });

        caps.logger.use.info(`SQLite 数据库已就绪: ${dbPath}`);

        // 开库跨了 await：激活可能已在关闭，迟到的清理照样会被执行，句柄不会漏
        caps.lifecycle.use.onDispose(() => {
          service.close();
          caps.logger.use.info('SQLite 数据库已关闭');
        });
      } catch (err) {
        throw new TextError(t('openFailed', { error: textOf(err) }), { cause: err });
      }
    } catch (err) {
      db.close();
      throw err;
    }
  },
});
