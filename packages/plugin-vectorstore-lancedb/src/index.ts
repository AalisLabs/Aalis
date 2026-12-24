import { storage, toStorageUri } from '@aalis/api-storage';
import { type VectorSearchResult, type VectorStoreService, vectorstore } from '@aalis/api-vectorstore';
import type {} from '@aalis/api-webui'; // 加载插件定义的 subsystem 字段声明
import { config, definePlugin, lifecycle, logger, provide } from '@aalis/core';
import { type ConfigOf, configError, defineConfig, parseConfig } from '@aalis/schema-config';
import { TextError } from '@aalis/schema-i18n';
import { type Connection, connect, type Table as LanceTable } from '@lancedb/lancedb';
import type { FixedSizeList } from 'apache-arrow';
import { t } from './texts.js';

function toUri(input: string): string {
  const s = input.trim();
  return s ? toStorageUri(s) : configSchema.path.default;
}

const configSchema = defineConfig({
  path: {
    type: 'string',
    label: t('pathLabel'),
    default: 'data:/lancedb',
    onInvalid: 'error',
    description: t('pathDescription'),
  },
  tableName: {
    type: 'string',
    label: t('tableNameLabel'),
    default: 'vectors',
    onInvalid: 'error',
    description: t('tableNameDescription'),
  },
  optimizeEvery: {
    type: 'number',
    label: t('optimizeEveryLabel'),
    default: 500,
    description: t('optimizeEveryDescription'),
  },
  cleanupRetentionMinutes: {
    type: 'number',
    label: t('cleanupRetentionMinutesLabel'),
    default: 60,
    description: t('cleanupRetentionMinutesDescription'),
  },
});

// ===== 配置 =====

type LanceDBConfig = ConfigOf<typeof configSchema>;

/**
 * 构造匹配 metadata_json 里某个 JSON 字段的 SQL LIKE 谓词（供 LanceDB 原生 delete 与检索的 where 用，不载入 JS）。
 * metadata 以紧凑 JSON.stringify 存于 metadata_json 字符串列，字段形如 `"key":<json值>`，其后必跟 `,` 或 `}`。
 * 故按 `"key":<json值>` + 边界 子串匹配：字符串值自带引号（自定界），数字值靠尾随 `,`/`}` 定界，
 * 杜绝「"timestamp":1751 误配 17510」这类数字前缀误删。转义 LIKE 特殊字符（\ % _）与 SQL 单引号。
 * 值是数组时等于其中之一就算：逐个 LIKE 的耗时随个数涨，改为取出这个字段的 JSON 值再比，几百个与一个一样快。
 */
export function metaJsonFieldPredicate(key: string, value: unknown): string {
  if (Array.isArray(value)) {
    if (value.length === 0) return 'false';
    const listed = value.map(each => `'${JSON.stringify(each).replace(/'/g, "''")}'`).join(', ');
    return `(regexp_match(metadata_json, '"${key}":("(?:[^"\\\\]|\\\\.)*"|[^",}]*)'))[1] IN (${listed})`;
  }
  const kv = `"${key}":${JSON.stringify(value)}`;
  const esc = (s: string): string => s.replace(/([\\%_])/g, '\\$1').replace(/'/g, "''");
  const e = esc(kv);
  return `(metadata_json LIKE '%${e},%' ESCAPE '\\' OR metadata_json LIKE '%${e}}%' ESCAPE '\\')`;
}

/** filter 各字段的谓词按 AND 连起来（检索、列出与按条件删除共用）；空 filter 为 undefined */
function filterPredicate(filter: Record<string, unknown>): string | undefined {
  const clauses = Object.entries(filter).map(([key, value]) => metaJsonFieldPredicate(key, value));
  return clauses.length > 0 ? clauses.join(' AND ') : undefined;
}

/**
 * 向量的维度要与表的相同（换了维度不同的 embedding 模型时不同），写入与检索都先核：LanceDB 自己不拦，写入按表的维度截断或补空、
 * 照报成功，检索只报找不到匹配的向量列
 */
async function assertDimension(table: LanceTable, vector: number[]): Promise<void> {
  const { fields } = await table.schema();
  const { listSize } = fields.find(field => field.name === 'vector')!.type as FixedSizeList;
  if (vector.length !== listSize)
    throw new TextError(t('dimensionMismatch', { table: table.name, size: listSize, given: vector.length }));
}

// ===== LanceDB 向量存储实现 =====

export class LanceDBVectorStore implements VectorStoreService {
  private db!: Connection;
  private table: LanceTable | null = null;
  private readonly dbPath: string;
  private readonly tableName: string;
  /** 每写入多少条后台压实一次；<=0 关闭 */
  private readonly optimizeEvery: number;
  /** 压实回收的保留窗（毫秒）：比它更早的旧版本连同只被它们引用的数据文件删掉；见 runOptimize */
  private readonly cleanupRetentionMs: number;
  /** 自上次压实以来的写入计数 */
  private addsSinceOptimize = 0;
  /** 压实 single-flight：排着或在途的压实期间跳过新一轮，避免叠加 */
  private optimizing: Promise<void> | null = null;
  /**
   * 写入与结构性表操作的串行链：add、optimize、deleteByFilter、clear 一个做完下一个才开始。
   * 压实回收带 deleteUnverified，没被任何版本引用的文件不论新旧都删，与写入重叠就会删掉在途写入的数据文件，此后压实与检索都报
   * 找不到文件；optimize、deleteByFilter、clear 重建或压实整张表，彼此重叠会踩踏同一表目录（如后台压实与清空的删表重建重叠，
   * 删除不生效甚至表损坏）。同一个库实例上的这些操作一律排到本链上
   */
  private structuralOps: Promise<unknown> = Promise.resolve();
  /** 关闭开始后置上：排着还没开始的压实不再起 */
  private closed = false;
  private logger?: {
    info: (msg: string, ...a: unknown[]) => void;
    warn: (msg: string, ...a: unknown[]) => void;
    debug: (msg: string, ...a: unknown[]) => void;
  };

  constructor(
    dbPath: string,
    tableName: string,
    optimizeEvery: number,
    cleanupRetentionMinutes: number,
    logger?: LanceDBVectorStore['logger'],
  ) {
    this.dbPath = dbPath;
    this.tableName = tableName;
    this.optimizeEvery = optimizeEvery;
    this.cleanupRetentionMs = Math.max(1, cleanupRetentionMinutes) * 60_000;
    this.logger = logger;
  }

  /** 把写入与结构性表操作排到同一条串行链上执行（见 structuralOps） */
  private serialize<T>(fn: () => Promise<T>): Promise<T> {
    const run = this.structuralOps.then(fn, fn);
    this.structuralOps = run.then(
      () => undefined,
      () => undefined,
    );
    return run;
  }

  /**
   * 初始化连接（必须在使用前调用）。没初始化成就不留下开着的连接：连上库之后的一步失败时（如表目录在、却不是有效的数据集）
   * 关掉库再抛
   */
  async init(): Promise<void> {
    this.db = await connect(this.dbPath);
    try {
      // 尝试打开已有表
      const tableNames = await this.db.tableNames();
      if (tableNames.includes(this.tableName)) {
        this.table = await this.db.openTable(this.tableName);
        this.runOptimize();
      }
    } catch (err) {
      this.db.close();
      throw err;
    }
  }

  /**
   * 写入一条，经串行链（见 structuralOps）：并发的写入按发起的先后一条接一条做，排在压实、删除、清空之后的等它们做完。
   * 还没有表句柄时这一条随打开或建表写入，不计入压实间隔
   */
  async add(vector: number[], metadata: Record<string, unknown>): Promise<void> {
    const record = {
      vector,
      metadata_json: JSON.stringify(metadata),
    };
    await this.serialize(async () => {
      if (!this.table) {
        this.table = await this.initTable(record);
        return;
      }
      await assertDimension(this.table, vector);
      await this.table.add([record]);
      this.maybeOptimize();
    });
  }

  /**
   * 取表句柄并写入首条。open-first：表可能已由别的实例或进程建好，先查先开，存在就打开并补写首条，确实不存在才建。
   * 失败时表句柄仍为空，下一条写入重新走这一步
   */
  private async initTable(firstRecord: { vector: number[]; metadata_json: string }): Promise<LanceTable> {
    const names = await this.db.tableNames();
    if (names.includes(this.tableName)) {
      const t = await this.db.openTable(this.tableName);
      await assertDimension(t, firstRecord.vector);
      await t.add([firstRecord]);
      return t;
    }
    const t = await this.db.createTable(this.tableName, [firstRecord]);
    this.logger?.info(`LanceDB 表「${this.tableName}」已创建`);
    return t;
  }

  /**
   * 达到间隔阈值后后台压实：合并每条 add 产生的碎片，并回收保留窗以前的旧版本与无主文件（见 runOptimize）。
   * 触发它的那条写入不等它；它排在串行链上，之后发起的写入等它做完。single-flight（排着或在途的压实期间跳过）、
   * 吞错（压实失败不影响写入，下轮重试）。
   */
  private maybeOptimize(): void {
    if (this.optimizeEvery <= 0 || this.optimizing) return;
    if (++this.addsSinceOptimize < this.optimizeEvery) return;
    this.addsSinceOptimize = 0;
    this.runOptimize();
  }

  /**
   * 后台压实一轮（single-flight、经串行链与写入、删除、清空互斥、吞错）。
   *
   * 除计数触发外，启动重开旧表时也调一次：写入计数是内存态、**重启即归零**，
   * 上一会话攒下的碎片否则要等本会话重新写满一个阈值才有机会合并——实测可
   * 累积 1385 个数据文件 / 362 MB 无人回收。启动压实对已紧实的表近乎免费。
   */
  private runOptimize(): void {
    if (this.optimizeEvery <= 0 || this.optimizing) return;
    if (!this.table) return;
    // 经串行链执行：与写入、deleteByFilter、clear 互斥。链内读 this.table（而非捕获旧引用），
    // 确保压实的是当前表——若排队期间 /clear 重建了表，则压实新表；若表已被清空则跳过。
    this.optimizing = this.serialize(async () => {
      const t = this.closed ? null : this.table;
      if (!t) return null;
      // 显式传 cleanupOlderThan（否则沿用默认 7 天保留窗，高频压实下 data/ 累到数百 GB）：比现在减保留窗更早的旧版本
      // 连同只被它们引用的数据文件删掉。deleteUnverified 另把没被任何版本引用的文件删掉，不论新旧（实测刚写出、还没提交的
      // 数据文件同样被删），所以回收期间不能有本实例的在途写入：由串行链保证。别的进程同时写同一张表不在保证之内
      return t.optimize({ cleanupOlderThan: new Date(Date.now() - this.cleanupRetentionMs), deleteUnverified: true });
    })
      .then(stats => {
        if (!stats) return;
        const removed = stats.compaction.fragmentsRemoved;
        const freedMB = Math.round(stats.prune.bytesRemoved / 1024 / 1024);
        if (removed > 0 || freedMB > 0) {
          this.logger?.info(
            `LanceDB 压实完成：合并 ${removed} 碎片、清理 ${stats.prune.oldVersionsRemoved} 旧版本、回收 ${freedMB} MB`,
          );
        } else {
          // 零回收也要留痕：否则「跑了没东西可收」与「根本没触发」在日志里不可分辨
          this.logger?.debug('LanceDB 压实完成：无可回收（碎片已并、无过期版本）');
        }
      })
      .catch(err => {
        this.logger?.warn(
          `LanceDB 压实失败（不影响写入，下轮重试）：${err instanceof Error ? err.message : String(err)}`,
        );
      })
      .finally(() => {
        this.optimizing = null;
      });
  }

  async search(
    queryVector: number[],
    topK: number,
    filter: Record<string, unknown> = {},
  ): Promise<VectorSearchResult[]> {
    if (!this.table) return [];

    const count = await this.table.countRows();
    if (count === 0) return [];
    await assertDimension(this.table, queryVector);

    // 显式用余弦度量：默认是 L2，1-L2 既非相似度也与 flat 后端（归一化点积=余弦）量纲不一致，
    // 会让 memory-vector 的 minScore 阈值与时间加权融合在两后端含义不同。余弦距离 = 1-余弦相似度，
    // 故下面 1 - _distance = 余弦相似度，与 flat 完全一致（余弦 scale-invariant，无需归一化）。
    const query = this.table.query().nearestTo(queryVector).distanceType('cosine').limit(topK);
    // LanceDB 默认先筛后找：交回的是匹配的向量里最近的 topK 条
    const predicate = filterPredicate(filter);
    if (predicate) query.where(predicate);
    const results = await query.toArray();

    return results.map(row => ({
      score: 1 - (row._distance ?? 0),
      metadata: JSON.parse(row.metadata_json as string) as Record<string, unknown>,
    }));
  }

  async size(): Promise<number> {
    if (!this.table) return 0;
    return this.table.countRows();
  }

  /** 删表，经串行链：在途与排在前面的写入（含建表）做完才删，之后的写入重新建表 */
  async clear(): Promise<void> {
    await this.serialize(async () => {
      if (this.table) {
        this.table.close();
        this.table = null;
      }
      const tableNames = await this.db.tableNames();
      if (tableNames.includes(this.tableName)) {
        await this.db.dropTable(this.tableName);
      }
    });
  }

  async list(filter: Record<string, unknown>): Promise<Record<string, unknown>[]> {
    if (!this.table) return [];
    const query = this.table.query().select(['metadata_json']);
    const predicate = filterPredicate(filter);
    if (predicate) query.where(predicate);
    const rows = await query.toArray();
    return rows.map(row => JSON.parse(row.metadata_json as string) as Record<string, unknown>);
  }

  async deleteByFilter(filter: Record<string, unknown>): Promise<number> {
    // 走串行链：与写入、后台压实、clear 互斥。用 LanceDB 原生 delete(SQL 谓词) 原地删除 ——
    // 绝不把整表读进 JS：query().toArray() 全表载入 + 复制重建，在大库（十万+条向量）上
    // 直接 OOM 硬崩（进程被杀、不留日志），且逐轮回滚会 N 次触发。
    return this.serialize(async () => {
      if (!this.table) return 0;
      const predicate = filterPredicate(filter);
      if (!predicate) return 0; // 空过滤器不删（防误清全库）
      const before = await this.table.countRows();
      if (before === 0) return 0;
      await this.table.delete(predicate);
      const after = await this.table.countRows();
      return before - after;
    });
  }

  async save(): Promise<void> {
    // LanceDB 自动持久化，无需手动 save
  }

  /**
   * 先等串行链上排着与在途的写入和结构操作做完，再关表、关库。压实没有中止参数，只能等它做完：压实途中关表，进程在原生层
   * 段错误退出（@lancedb/lancedb 0.27.1 实测）。
   */
  async close(): Promise<void> {
    this.closed = true;
    await this.structuralOps;
    if (this.table) {
      this.table.close();
      this.table = null;
    }
    this.db.close();
  }
}

// ===== 插件入口 =====

// storage 是 required 而非 optional：数据目录经存储服务解析（resolveLocalPath），没有它连库都无法打开。
const uses = { storage, provide, config, logger, lifecycle };

export default definePlugin({
  name: '@aalis/plugin-vectorstore-lancedb',
  displayName: t('displayName'),
  subsystem: 'embedding',
  configSchema,
  uses,
  async apply({ storage, provide, config, logger, lifecycle }) {
    const cfg: LanceDBConfig = parseConfig(configSchema, config.use, logger.use);
    if (!cfg.tableName.trim()) throw configError(t('tableNameEmpty'));

    const gateway = storage.use;
    const dbUri = toUri(cfg.path);
    const dbPath = await gateway.resolveLocalPath(dbUri, 'write');
    const store = new LanceDBVectorStore(
      dbPath,
      cfg.tableName,
      cfg.optimizeEvery,
      cfg.cleanupRetentionMinutes,
      logger.use,
    );

    await store.init();
    // 打开库之后就登记：后面的步骤失败时，打开的库、表与启动时起的压实同样由它收。建库跨 await，激活可能已在关闭：迟到的
    // 清理照样被执行
    lifecycle.use.onDispose(async () => {
      await store.close();
    }, 'lancedb:store.close');

    const count = await store.size();
    logger.use.info(`LanceDB 向量数据库已加载: ${count} 条记录, URI=${dbUri}, 表=${cfg.tableName}`);

    provide.use(vectorstore, store, { priority: 10 });
  },
});
