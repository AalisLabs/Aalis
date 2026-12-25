import { DEFAULT_APP_NAMES, type HostPaths, hostPaths } from '@aalis/api-host-paths';
import {
  type ArchiveVerifier,
  escapeRegExp,
  type HistoryEntry,
  inJson,
  type MemoryService,
  type MessageSearchQuery,
  type MetadataEntry,
  type MetadataOp,
  memory,
  type RecentMessageRecord,
  type RecentMessagesAcrossSessionsQuery,
  replaceLiteral,
  searchMatcher,
  storedMessage,
  storedValue,
} from '@aalis/api-memory';
import { network } from '@aalis/api-network';
import type {} from '@aalis/api-webui'; // 加载插件定义的 subsystem 字段声明
import {
  type BoundOf,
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
import {
  type ConfigOf,
  configError,
  defineConfig,
  type LiveConfigOf,
  parseConfig,
  parseInstanceId,
} from '@aalis/schema-config';
import { TextError, textOf } from '@aalis/schema-i18n';
import { CONTROL_KINDS, type Message, WellKnownMetadataKeys } from '@aalis/schema-message';
import { type Collection, type Db, type FindCursor, MongoClient, type ObjectId } from 'mongodb';
import { t } from './texts.js';

const configSchema = defineConfig({
  uri: {
    type: 'string',
    label: 'MongoDB URI',
    required: true,
    default: 'mongodb://localhost:27017',
    onInvalid: 'error',
    secret: true,
    description: t('uriDescription'),
  },
  database: {
    type: 'string',
    label: t('databaseLabel'),
    default: '',
    onInvalid: 'error',
    description: t('databaseDescription'),
  },
  claimFrom: {
    type: 'string',
    label: t('claimFromLabel'),
    default: '',
    onInvalid: 'error',
    description: t('claimFromDescription'),
  },
  collection: {
    type: 'string',
    label: t('collectionLabel'),
    default: 'messages',
    onInvalid: 'error',
    description: t('collectionDescription'),
  },
  connectTimeoutMs: {
    type: 'number',
    label: t('connectTimeoutMsLabel'),
    default: 5000,
    description: t('connectTimeoutMsDescription'),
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

// ===== 配置 =====

/** 交回此刻的两个条数上限：每次查询开头读一次，配置改了，下一次查询就用新值 */
type Limits = () => LiveConfigOf<typeof configSchema>;

type MongoMemoryConfig = Pick<ConfigOf<typeof configSchema>, 'uri' | 'database'> &
  Partial<Omit<ConfigOf<typeof configSchema>, 'uri' | 'database'>> & { limits: Limits };

/** 库的归属记录：元数据集合里的一条，命名空间专用，不与插件的元数据混在一起（不算插件的命名空间，listMetadataNamespaces 不列） */
const OWNER_NAMESPACE = 'aalis.data';
const OWNER_KEY = 'owner';

// ===== 数据库文档类型 =====

/**
 * 一条消息的文档：消息存下的样子（storedMessage）的各字段，没有的字段不写。以前写下的文档里没给的字段是 null（驱动的缺省把
 * undefined 存成 null），读回时与没有一样
 */
interface MessageDocument {
  sessionId: string;
  role: string;
  /** Message.kind（与 role 正交的子分类，如 'event-marker' / 'cross-session-delegation' / 'outbound-image' / 'poke' 等） */
  kind?: string | null;
  content?: string | null;
  toolCalls?: unknown[] | null;
  toolCallId?: string | null;
  name?: string | null;
  reasoningContent?: string | null;
  timestamp: number;
  archived?: boolean;
  metadata?: Record<string, unknown> | null;
  segments?: unknown[] | null;
  createdAt: Date;
}

// ===== MongoDB 实现 =====

interface MetadataDocument {
  namespace: string;
  key: string;
  data: Record<string, unknown>;
  /** 本插件写入时总会带上；手工导入等外部写入的文档可能缺 */
  updatedAt?: Date;
}

/**
 * 游标按 limit 取前若干条：limit 为 0 时为空（MongoDB 的 limit(0) 表示不限条数，不能透传）；为 Infinity 时不设
 * （limit 要是整数）
 */
async function limited<T>(cursor: FindCursor<T>, limit: number): Promise<T[]> {
  if (limit === 0) return [];
  return (limit === Infinity ? cursor : cursor.limit(limit)).toArray();
}

/** 对话消息：kind 不属于 CONTROL_KINDS（没有 kind 的也算，$nin 不排除缺这个字段的文档） */
const SAID = { kind: { $nin: [...CONTROL_KINDS] } };

/** searchMessages 一次取这么多条来认 */
const SEARCH_BATCH = 500;

/** @internal 只为测试导出：以替身集合直接构造（经 apply 会连真实的 mongod），不是公开 API */
/** 元数据条目的 data 读得出：是对象（不是 null、数组与别的值） */
const isMetadataObject = (data: unknown): data is Record<string, unknown> =>
  typeof data === 'object' && data !== null && !Array.isArray(data);

export class MongoMemoryService implements MemoryService {
  private collection: Collection<MessageDocument>;
  private meta: Collection<MetadataDocument>;
  private readonly limits: Limits;
  /** listMetadata 跳过读不出的文档时由它点名 */
  private readonly logger: Pick<Logger, 'warn'>;

  constructor(
    collection: Collection<MessageDocument>,
    meta: Collection<MetadataDocument>,
    opts: { limits: Limits; logger: Pick<Logger, 'warn'> },
  ) {
    this.collection = collection;
    this.meta = meta;
    this.logger = opts.logger;
    this.limits = opts.limits;
  }

  /** 一条消息的文档：消息照存的规则（见 saveMessage）存，没有的字段不写；归档的带 archived: true */
  private static docOf(sessionId: string, message: Message, archived: boolean): MessageDocument {
    return { sessionId, ...storedMessage(message), ...(archived ? { archived } : {}), createdAt: new Date() };
  }

  async saveMessage(sessionId: string, message: Message): Promise<void> {
    await this.collection.insertOne(MongoMemoryService.docOf(sessionId, message, false));
  }

  async appendEntries(sessionId: string, entries: readonly HistoryEntry[]): Promise<void> {
    if (entries.length === 0) return;
    // 有序写入：_id 随写入递增，同毫秒的读回时就是给的先后。不是事务，中途出错时之前的已写
    await this.collection.insertMany(
      entries.map(({ message, archived }) => MongoMemoryService.docOf(sessionId, message, archived)),
      { ordered: true },
    );
  }

  async readEntries(sessionId: string, { after, limit }: { after?: number; limit: number }): Promise<HistoryEntry[]> {
    const later = after === undefined ? {} : { $gt: after };
    // 第 limit 条的时间戳：读到它那一毫秒的整组为止；不够 limit 条时读完。按 (sessionId, timestamp) 索引跳过前 limit - 1 条，
    // 不从会话开头数
    const [edge] = await this.collection
      .find(after === undefined ? { sessionId } : { sessionId, timestamp: later })
      .sort({ timestamp: 1 })
      .skip(limit - 1)
      .limit(1)
      .project<{ timestamp: number }>({ _id: 0, timestamp: 1 })
      .toArray();
    const range = edge ? { ...later, $lte: edge.timestamp } : later;
    const docs = await this.collection
      .find(Object.keys(range).length > 0 ? { sessionId, timestamp: range } : { sessionId })
      .sort({ timestamp: 1, _id: 1 })
      .toArray();
    return docs.map(doc => ({ message: this.docToMessage(doc), archived: doc.archived === true }));
  }

  async listSessions(): Promise<string[]> {
    return this.collection.distinct('sessionId');
  }

  /** 文档读回成消息：以前写下的文档里为 null 的字段与没有一样（见 MessageDocument） */
  private docToMessage(doc: MessageDocument): Message {
    return {
      role: doc.role as Message['role'],
      kind: doc.kind ?? undefined,
      content: doc.content ?? null,
      toolCalls: (doc.toolCalls ?? undefined) as Message['toolCalls'],
      toolCallId: doc.toolCallId ?? undefined,
      name: doc.name ?? undefined,
      timestamp: doc.timestamp,
      reasoningContent: doc.reasoningContent ?? undefined,
      segments: (doc.segments ?? undefined) as Message['segments'],
      metadata: doc.metadata ?? undefined,
    };
  }

  async getHistory(sessionId: string, limit = 50): Promise<Message[]> {
    // 条数为 0 时为空，不带最后一条对话消息之后的标记
    if (limit === 0) return [];
    const active = { sessionId, archived: { $ne: true } };
    // 只数对话消息：读出第 limit+1 新的那条对话消息之后的全部，夹在其间的标记一并带回；没有这一条（不超过 limit 条）时是全部
    const [before] =
      limit === Infinity
        ? []
        : await this.collection
            .find({ ...active, ...SAID })
            .sort({ timestamp: -1, _id: -1 })
            .skip(limit)
            .limit(1)
            .toArray();
    // sort 必须带 _id 次键：同毫秒写入的消息（如同一轮的 assistant+tool 合成对）
    // 在纯 timestamp 排序下平票顺序不稳定，读回时 tool 可能排到 assistant 前面，
    // 被 sanitizeToolCallHistory 当作孤儿整组丢弃。_id 单调递增即插入序。
    const docs = await this.collection
      .find(
        before
          ? {
              ...active,
              $or: [
                { timestamp: { $gt: before.timestamp } },
                { timestamp: before.timestamp, _id: { $gt: before._id } },
              ],
            }
          : active,
      )
      .sort({ timestamp: -1, _id: -1 })
      .toArray();
    docs.reverse();
    return docs.map(doc => this.docToMessage(doc));
  }

  async countHistory(sessionId: string): Promise<number> {
    return this.collection.countDocuments({ sessionId, archived: { $ne: true }, ...SAID });
  }

  async getFullHistory(sessionId: string, limit = 200): Promise<Message[]> {
    // 同 getHistory：_id 次键保证同毫秒消息按插入序稳定返回
    const docs = await limited(this.collection.find({ sessionId }).sort({ timestamp: -1, _id: -1 }), limit);
    docs.reverse();
    return docs.map(doc => this.docToMessage(doc));
  }

  async clearSession(sessionId: string): Promise<void> {
    await this.collection.deleteMany({ sessionId });
  }

  async getMessagesBySessionRange(sessionId: string, fromTs: number, toTs: number): Promise<Message[]> {
    const docs = await this.collection
      .find({ sessionId, timestamp: { $gte: fromTs, $lte: toTs } })
      .sort({ timestamp: 1, _id: 1 })
      .limit(Math.max(1, this.limits().rangeQueryLimit))
      .toArray();
    return docs.map(doc => this.docToMessage(doc));
  }

  async getRecentMessagesAcrossSessions(query: RecentMessagesAcrossSessionsQuery): Promise<RecentMessageRecord[]> {
    const limit = Math.max(0, Math.min(query.limit, Math.max(1, this.limits().crossSessionMaxLimit)));
    const filter: Record<string, unknown> = {
      archived: { $ne: true },
      role: { $in: query.roles },
    };
    // $nin 不排除没有 kind 的文档，与另几家后端一致
    if (query.excludeKinds && query.excludeKinds.length > 0) filter.kind = { $nin: query.excludeKinds };
    if (typeof query.sinceTs === 'number') {
      filter.timestamp = { $gte: query.sinceTs };
    }
    if (query.excludeSessionIds && query.excludeSessionIds.length > 0) {
      filter.sessionId = { $nin: query.excludeSessionIds };
    }

    const docs = await limited(this.collection.find(filter).sort({ timestamp: -1 }), limit);
    docs.reverse();

    return docs.map(d => ({
      sessionId: d.sessionId,
      message: this.docToMessage(d),
    }));
  }

  async searchMessages(query: MessageSearchQuery): Promise<RecentMessageRecord[]> {
    const { text, roles, speaker, sinceTs = -Infinity, untilTs = Infinity, limit } = query;
    const all: Record<string, unknown>[] = [
      { sessionId: { $in: query.sessionIds }, timestamp: { $gte: sinceTs, $lte: untilTs }, ...SAID },
    ];
    if (roles) all.push({ role: { $in: roles } });
    if (speaker !== undefined) {
      const label = { $regex: escapeRegExp(speaker) };
      all.push({
        $or: [
          { [`metadata.${WellKnownMetadataKeys.UserId}`]: speaker },
          { [`metadata.${WellKnownMetadataKeys.SenderLabel}`]: label },
        ],
      });
    }
    if (text !== undefined) {
      const having = (written: string) => ({ $regex: escapeRegExp(written), $options: 'i' });
      // 可见正文同 visibleText
      const visible = `metadata.${WellKnownMetadataKeys.VisibleContent}`;
      all.push({
        $or: [
          { [visible]: having(text) },
          { [visible]: null, content: having(text) },
          ...inJson(text).map(written => ({ 'toolCalls.function.arguments': having(written) })),
        ],
      });
    }
    // 先在库里粗筛、只排编号（服务端的内存排序有上限，全文一起排会超；timestamp 是排序键，投影里要留着），再从新到旧一批批取来认，
    // 够 limit 条就停。_id 次键：同毫秒的按写入序
    const newestFirst = { timestamp: -1, _id: -1 } as const;
    const hits = await this.collection
      .find({ $and: all })
      .sort(newestFirst)
      .project<{ _id: ObjectId }>({ _id: 1, timestamp: 1 })
      .toArray();
    const matches = searchMatcher(query);
    const found: RecentMessageRecord[] = [];
    for (let i = 0; i < hits.length && found.length < limit; i += SEARCH_BATCH) {
      const ids = hits.slice(i, i + SEARCH_BATCH).map(({ _id }) => _id);
      for (const doc of await this.collection
        .find({ _id: { $in: ids } })
        .sort(newestFirst)
        .toArray()) {
        const message = this.docToMessage(doc);
        if (matches(message)) found.push({ sessionId: doc.sessionId, message });
      }
    }
    return found.slice(0, limit).reverse();
  }

  async archiveSpan(
    sessionId: string,
    { count, keep }: { count: number; keep: readonly number[] },
    verify?: ArchiveVerifier,
  ): Promise<number> {
    // 与 getHistory 同序：_id 次键让同毫秒的消息按插入序数位置
    const cursor = this.collection.find({ sessionId, archived: { $ne: true } }).sort({ timestamp: 1, _id: 1 });
    if (!verify) cursor.project({ _id: 1 });
    const docs = await limited(cursor, count);
    verify?.(docs.map(doc => this.docToMessage(doc)));
    const kept = new Set(keep);
    const result = await this.collection.updateMany(
      { _id: { $in: docs.filter((_, i) => !kept.has(i)).map(d => d._id) } },
      { $set: { archived: true } },
    );
    return result.modifiedCount;
  }

  async restoreArchived(sessionId: string, { after, at }: { after: number; at: readonly number[] }): Promise<number> {
    const result = await this.collection.updateMany(
      { sessionId, archived: true, $or: [{ timestamp: { $gt: after } }, { timestamp: { $in: [...at] } }] },
      { $set: { archived: false } },
    );
    return result.modifiedCount;
  }

  /** 只清消息（含归档）；元数据由归属插件经 memory:clear 自行清理（见 api-memory 的 clearAll 契约） */
  async clearAll(): Promise<void> {
    await this.collection.deleteMany({});
  }

  // ----- 结构化元数据存储 -----

  async saveMetadata(namespace: string, key: string, data: Record<string, unknown>): Promise<void> {
    await this.meta.updateOne(
      { namespace, key },
      { $set: { data: storedValue(data), updatedAt: new Date() } },
      { upsert: true },
    );
  }

  async getMetadata(namespace: string, key: string): Promise<Record<string, unknown> | undefined> {
    const doc = await this.meta.findOne({ namespace, key });
    if (!doc) return undefined;
    // 外部写入的文档 data 不是对象的报错点名：当作没有的话，调用方随后的保存会把这份文档盖掉
    if (!isMetadataObject(doc.data)) throw new TextError(t('metadataUnreadable', { namespace, key }));
    return doc.data;
  }

  async listMetadata(namespace: string): Promise<MetadataEntry[]> {
    const docs = await this.meta.find({ namespace }).toArray();
    // 外部写入的文档可能缺字段：data 不是对象的跳过并点名键，不让整个命名空间读失败（各插件整体清空命名空间时
    // 经 listMetadataKeys 列键，这些文档照样删掉）；写入时间缺失或不是日期的照常返回，updatedAt 记 0
    const entries: MetadataEntry[] = [];
    for (const d of docs) {
      if (!isMetadataObject(d.data)) {
        this.logger.warn(`元数据 ${namespace}/${d.key} 的 data 不是对象，已跳过`);
        continue;
      }
      entries.push({ key: d.key, data: d.data, updatedAt: d.updatedAt instanceof Date ? d.updatedAt.getTime() : 0 });
    }
    return entries;
  }

  async listMetadataKeys(namespace: string): Promise<string[]> {
    const docs = await this.meta.find({ namespace }).project<{ key: string }>({ _id: 0, key: 1 }).toArray();
    return docs.map(d => d.key);
  }

  async listMetadataNamespaces(): Promise<string[]> {
    return this.meta.distinct('namespace', { namespace: { $ne: OWNER_NAMESPACE } });
  }

  async commitMetadata(ops: readonly MetadataOp[]): Promise<void> {
    if (ops.length === 0) return;
    // bulkWrite 是单次往返；**但它不是事务**——MongoDB 的多文档事务要求副本集，
    // 而本插件对单机部署也要能用。ordered:true 保证按序执行、遇错即停，
    // 于是失败点之前的写已生效、之后的未执行，不会出现乱序的半新半旧。
    // 先把整批的 data 存成要存的样子：不可序列化的让整批不生效
    const data = ops.map(o => (o.op === 'put' ? storedValue(o.data) : undefined));
    await this.meta.bulkWrite(
      ops.map((o, i) =>
        o.op === 'put'
          ? {
              updateOne: {
                filter: { namespace: o.namespace, key: o.key },
                update: { $set: { data: data[i], updatedAt: new Date(o.updatedAt ?? Date.now()) } },
                upsert: true,
              },
            }
          : { deleteOne: { filter: { namespace: o.namespace, key: o.key } } },
      ),
      { ordered: true },
    );
  }

  async deleteMetadata(namespace: string, key: string): Promise<void> {
    await this.meta.deleteOne({ namespace, key });
  }

  async updateMessageContent(sessionId: string, oldText: string, newText: string, recentLimit = 100): Promise<number> {
    // 两段文字照存的规则（见 saveMessage）
    const [from, to] = storedValue([oldText, newText]);
    // 找到最近含 oldText 的消息
    const docs = await limited(
      this.collection.find({ sessionId, content: { $regex: escapeRegExp(from) } }).sort({ timestamp: -1 }),
      recentLimit,
    );
    if (docs.length === 0) return 0;

    let count = 0;
    for (const doc of docs) {
      if (doc.content?.includes(from)) {
        const updated = replaceLiteral(doc.content, from, to);
        await this.collection.updateOne({ _id: doc._id }, { $set: { content: updated } });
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
    const { matchedCount } = await this.collection.updateMany(
      { sessionId, timestamp },
      { $set: storedValue({ content, metadata }) },
    );
    return matchedCount;
  }

  async deleteMessagesByTimestamps(sessionId: string, timestamps: number[]): Promise<number> {
    if (timestamps.length === 0) return 0;
    const r = await this.collection.deleteMany({ sessionId, timestamp: { $in: timestamps } });
    return r.deletedCount ?? 0;
  }
}

// ===== 插件入口 =====

/**
 * 脱敏 MongoDB 连接串里的密码（userinfo 的 password 段），用于日志，避免明文口令泄漏。
 * `mongodb://user:pass@host` → `mongodb://user:***@host`；无凭证的串（如 localhost）原样返回。
 */
export function redactMongoUri(uri: string): string {
  return uri.replace(/^(mongodb(?:\+srv)?:\/\/[^:@/]+:)[^@]*(@)/i, '$1***$2');
}

const uses = {
  logger,
  config,
  lifecycle,
  provide,
  network,
  paths: optional(hostPaths),
  /** 写了 live 的配置（改了当场生效）从这里现读：宿主配置文档里本实例的那一段 */
  document: optional(ownHostConfig),
};
type Caps = BoundOf<typeof uses>;

export default definePlugin({
  name: '@aalis/plugin-memory-mongodb',
  displayName: t('displayName'),
  subsystem: 'memory',
  configSchema,
  reusable: true,
  uses,
  apply: connectAndProvide,
});

async function connectAndProvide(caps: Caps): Promise<void> {
  const { logger, lifecycle, provide } = caps;
  const cfg = parseConfig(configSchema, caps.config.use, logger.use);
  const mongoConfig: MongoMemoryConfig = {
    ...cfg,
    database: cfg.database.trim(),
    claimFrom: cfg.claimFrom.trim(),
    limits: liveConfig(configSchema, caps),
  };

  logger.use.info(`正在连接 MongoDB: ${redactMongoUri(mongoConfig.uri)} (超时: ${mongoConfig.connectTimeoutMs}ms)`);

  const client = new MongoClient(mongoConfig.uri, {
    serverSelectionTimeoutMS: mongoConfig.connectTimeoutMs,
    connectTimeoutMS: mongoConfig.connectTimeoutMs,
  });
  // 驱动只认 SOCKS5 代理：本实例的出口是 HTTP 代理时，本机回环以外的数据库主机连不了，不连、报错写明。主机取驱动解析好的
  // 连接串（mongodb+srv 的是 SRV 域名）；域套接字没有主机，不经网络
  const { hosts, srvHost } = client.options;
  for (const host of srvHost ? [srvHost] : hosts.flatMap(address => address.host ?? [])) {
    if (caps.network.use.routeFor(host).kind === 'proxy') {
      throw configError(t('httpProxyUnsupported', { host, instance: lifecycle.use.id }));
    }
  }
  await openAndProvide(
    client,
    mongoConfig,
    { logger, lifecycle, provide },
    caps.paths.present ? caps.paths.use : undefined,
  );
}

/**
 * 本进程里各库（连接串 + 库名）由哪次激活使用。元数据集合固定名为 metadata、与消息集合同库，
 * 两个实例用同一个库就会共写，后激活的那个以配置错误失败；激活关闭时撤下自己的登记。
 */
const openedBy = new Map<string, LifecycleCap>();

/**
 * 库名留空时按数据目录与实例派生（见 deriveDatabase），登记占用后连接、核对库的归属、建索引并发布服务。
 * 停用或停机（lifecycle.signal abort）时 `client.close()`，让在途的连接与建索引以错误返回。
 * @internal 只为测试导出：以替身客户端直接调用（经 apply 会连真实的 mongod），不是公开 API
 */
export async function openAndProvide(
  client: MongoClient,
  mongoConfig: MongoMemoryConfig,
  { logger, lifecycle, provide }: Pick<Caps, 'logger' | 'lifecycle' | 'provide'>,
  /** 本次激活所在的应用与数据目录（宿主经 host-paths 给出；宿主不提供时按缺省的应用名，不做归属检查） */
  owner?: Pick<HostPaths, 'name' | 'data' | 'profile'>,
): Promise<void> {
  const { suffix } = parseInstanceId(lifecycle.use.id);
  const database = mongoConfig.database || deriveDatabase(owner ?? DEFAULT_APP_NAMES, suffix);
  if (Buffer.byteLength(database) > 63) {
    throw configError(t('databaseTooLong', { database, instance: lifecycle.use.id }));
  }
  const location = `${mongoConfig.uri}\n${database}`;
  const holder = openedBy.get(location);
  if (holder && holder.id !== lifecycle.use.id) {
    throw configError(t('databaseInUse', { database, holder: holder.id, instance: lifecycle.use.id }));
  }
  openedBy.set(location, lifecycle.use);
  lifecycle.use.onDispose(() => {
    if (openedBy.get(location) === lifecycle.use) openedBy.delete(location);
  });

  // 监听器同步执行、不得抛错：close 的拒绝吞掉
  const onAbort = (): void => void client.close().catch(() => {});
  lifecycle.use.signal.addEventListener('abort', onAbort, { once: true });
  try {
    await client.connect();
    // mongodb+srv 在 SRV 解析期间 close 不生效，连接会在 abort 之后照常建成：由这里抛出、下方 catch 关闭
    lifecycle.use.signal.throwIfAborted();
    const db: Db = client.db(database);
    const collection = db.collection<MessageDocument>(mongoConfig.collection!);
    const metaCollection = db.collection<MetadataDocument>('metadata');

    await metaCollection.createIndex({ namespace: 1, key: 1 }, { unique: true });
    if (owner)
      await claimOwnership(
        db,
        metaCollection,
        { dir: owner.data, instance: lifecycle.use.id },
        database,
        mongoConfig.claimFrom ?? '',
        logger.use,
      );
    lifecycle.use.signal.throwIfAborted();

    // 创建索引
    await collection.createIndex({ sessionId: 1, timestamp: 1 });
    await collection.createIndex({ archived: 1, timestamp: -1 });
    lifecycle.use.signal.throwIfAborted();

    const service = new MongoMemoryService(collection, metaCollection, {
      limits: mongoConfig.limits,
      logger: logger.use,
    });
    provide.use(memory, service, {
      // priority 与同类 memory provider 自文档化对照：
      //   sqlite=10（零配置默认）, mongodb=5（需服务，但更强）, inmemory=-100（仅测试）
      // 用户通过 servicePreferences 显式偏好时该字段不影响选择。
      priority: 5,
    });

    logger.use.info(`MongoDB 已连接: ${database}/${mongoConfig.collection}`);

    // 连接握手跨 await，关闭可能已开始；迟到的清理照样被执行
    lifecycle.use.onDispose(async () => {
      await client.close();
      logger.use.info('MongoDB 连接已关闭');
    }, 'mongodb:client.close');
  } catch (err) {
    await client.close().catch(() => {});
    // 库的归属不对是配置问题，不是连接失败：原样抛出，宿主按配置错误报一行
    if ((err as { name?: unknown } | null)?.name === 'ConfigError') throw err;
    throw new TextError(t('connectFailed', { error: textOf(err) }), { cause: err });
  } finally {
    lifecycle.use.signal.removeEventListener('abort', onAbort);
  }
}

/**
 * 库名留空时的派生，以应用名开头（下面以缺省的 aalis 为例）：主数据目录 aalis，profile 数据目录 aalis_<p>，带后缀的实例
 * 再加后缀（aalis-b、aalis_<p>_b）。应用名只含小写字母与数字；profile 只含小写字母、数字与连字符，不含下划线：profile
 * 与后缀之间用下划线接，两段拆得开，profile test-b 的主实例（aalis_test-b）与 profile test 的 :b 实例（aalis_test_b）
 * 不会撞名。
 */
function deriveDatabase({ name, profile }: Pick<HostPaths, 'name' | 'profile'>, suffix: string | undefined): string {
  if (profile === undefined) return suffix ? `${name}-${suffix}` : name;
  return suffix ? `${name}_${profile}_${suffix}` : `${name}_${profile}`;
}

/**
 * 核对库的归属：库里记着它归哪个数据目录与哪个实例。两个数据目录（例如两个部署目录各自的 data/，或复制出来的
 * 测试实例）连同一个 MongoDB、派生出同一个库名时，后来的那个以一行配置错误激活失败，不会共写。
 * 归属按数据目录的路径认，不按随机 id：复制数据目录时 id 会跟着复制，复制出来的实例就认不出来了。
 * 只在激活时核对一次：认领之后，原数据目录里还在跑的实例不会察觉，所以认领前要先停掉它。
 * - 没有记录、库里也没有数据：记下本数据目录，是新库。
 * - 没有记录、库里已有数据：不默认认走，要配置里写 claimFrom: unowned 才认领（迁移时由迁移脚本写好记录）。
 * - 记录是别的数据目录或别的实例：报错并点名；claimFrom 写的正是记录里的数据目录时改记到本数据目录（搬迁后认领）。
 * - 记录坏了（缺数据目录或实例）：报错；claimFrom: unowned 时改写。
 */
async function claimOwnership(
  db: Db,
  meta: Collection<MetadataDocument>,
  me: { dir: string; instance: string },
  database: string,
  claimFrom: string,
  logger: Logger,
): Promise<void> {
  const filter = { namespace: OWNER_NAMESPACE, key: OWNER_KEY };
  const mine = { dir: me.dir, instance: me.instance };
  const doc = await meta.findOne(filter);
  if (!doc) {
    if (claimFrom !== 'unowned' && (await hasData(db))) {
      throw configError(t('unownedData', { database, instance: me.instance }));
    }
    try {
      await meta.insertOne({ ...filter, data: mine, updatedAt: new Date() });
    } catch (err) {
      // 另一个数据目录同时在认领：唯一索引让后到的写入失败，按对方的记录重新核对
      if ((err as { code?: unknown }).code !== 11000) throw err;
      return claimOwnership(db, meta, me, database, claimFrom, logger);
    }
    logger.info(
      `MongoDB 库 ${database} 记下归属：数据目录 ${me.dir}，实例 ${me.instance}` +
        (claimFrom ? '；请从配置里删掉 claimFrom' : ''),
    );
    return;
  }
  const record = doc.data as { dir?: unknown; instance?: unknown } | null | undefined;
  const owner =
    typeof record?.dir === 'string' && typeof record.instance === 'string'
      ? { dir: record.dir, instance: record.instance }
      : undefined;
  if (owner?.dir === me.dir && owner.instance === me.instance) {
    if (claimFrom)
      logger.warn(`MongoDB 库 ${database} 本就归本数据目录，claimFrom 用不上了：请从 ${me.instance} 的配置里删掉它`);
    return;
  }
  if (owner ? claimFrom === owner.dir : claimFrom === 'unowned') {
    // 比对后写入：读到记录之后它被别人改了（两个数据目录同时认领）就不覆盖，按新的记录重新核对
    const { matchedCount } = await meta.updateOne(
      { ...filter, data: doc.data },
      { $set: { data: mine, updatedAt: new Date() } },
    );
    if (matchedCount === 0) return claimOwnership(db, meta, me, database, claimFrom, logger);
    logger.info(
      `MongoDB 库 ${database} 的归属改到数据目录 ${me.dir}，实例 ${me.instance}；认领已完成，请从配置里删掉 claimFrom`,
    );
    return;
  }
  if (!owner) {
    throw configError(
      t('ownerRecordBroken', { database, namespace: OWNER_NAMESPACE, key: OWNER_KEY, instance: me.instance }),
    );
  }
  if (owner.dir === me.dir) {
    throw configError(t('ownedBySibling', { database, owner: owner.instance, instance: me.instance, dir: owner.dir }));
  }
  throw configError(
    t('ownedByOtherDataDir', { database, dir: owner.dir, owner: owner.instance, instance: me.instance }),
  );
}

/**
 * 库里有没有数据（在还没有归属记录时调用）：任一集合里有文档。只看配置的消息集合不够：
 * 换过集合名的、只剩元数据的库，同样是别人的数据。只建了索引的空集合（上次激活中途失败留下的）不算。
 */
async function hasData(db: Db): Promise<boolean> {
  for (const { name } of await db.listCollections({}, { nameOnly: true }).toArray()) {
    if (name.startsWith('system.')) continue;
    if (await db.collection(name).findOne({}, { projection: { _id: 1 } })) return true;
  }
  return false;
}
