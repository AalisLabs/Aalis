import { isStorageNotFound, type StorageService, storage, toStorageUri } from '@aalis/api-storage';
import { type VectorSearchResult, type VectorStoreService, vectorstore } from '@aalis/api-vectorstore';
import { webuiServer } from '@aalis/api-webui';
import { config, definePlugin, lifecycle, logger, optional, provide } from '@aalis/core';
import { defineConfig, parseConfig } from '@aalis/schema-config';
import { TextError, type TextRef, textOf } from '@aalis/schema-i18n';
import { createWriteChain } from '@aalis/util-write-chain';
import { t } from './texts.js';

const configSchema = defineConfig({
  path: {
    type: 'string',
    label: t('pathLabel'),
    default: 'data:/vectorstore',
    onInvalid: 'error',
    description: t('pathDescription'),
  },
});

// ===== 向量计算 =====

function dotProduct(a: number[], b: number[]): number {
  // 维度不一致（多半换了 embedding 模型却复用旧库）→ 返回 -Infinity 而非读越界产 NaN：
  // 不匹配项自然排到末尾、并被下游 minScore 过滤掉，不污染排序、不静默清空。
  if (a.length !== b.length) return Number.NEGATIVE_INFINITY;
  let sum = 0;
  for (let i = 0; i < a.length; i++) sum += a[i] * b[i];
  return sum;
}

function normalize(vec: number[]): number[] {
  let norm = 0;
  for (const v of vec) norm += v * v;
  norm = Math.sqrt(norm);
  if (norm === 0) return vec;
  return vec.map(v => v / norm);
}

// ===== 平面向量存储实现 =====

interface StoredEntry {
  vector: number[];
  metadata: Record<string, unknown>;
}

/** 条目的 metadata 在 filter 的各字段上都等于给定值，给数组时等于其中之一（检索与按条件删除共用；空 filter 配上全部） */
function matcher(filter: Record<string, unknown>): (entry: StoredEntry) => boolean {
  const wanted = Object.entries(filter).map(([key, value]) => ({ key, values: new Set([value].flat()) }));
  return ({ metadata }) => wanted.every(({ key, values }) => values.has(metadata[key]));
}

export class FlatVectorStore implements VectorStoreService {
  private entries: StoredEntry[] = [];
  private readonly storage: StorageService;
  private readonly dataUri: string;
  private dirty = false;
  /** 盘上的不是现在这份库的原因：最近一次写盘失败（下一次写成时清掉），或 init 读不懂数据文件 */
  private failure: unknown;
  /** 维度不匹配只告警一次，避免每次召回刷屏 */
  private warnedDimMismatch = false;
  /**
   * 整库写盘。并发索引（默认 concurrency=10）会并发调 save()，裸 writeFile 同路径并发写可交错损坏 JSON，下次 init 只能按空库
   * 启动，写链让同一时刻只有一个写在跑。写失败（含库里混进 BigInt、循环引用这类序列化不了的值，或库涨到字符串上限）重标脏，
   * 等着它的 save 抛出原因，下次 save 重试。init 读不懂数据文件（不是「文件不存在」的读失败、解析失败、不是数组）时拒写（clear 也
   * 不例外），原文件留在原位等人修；本次运行只在内存里工作
   */
  private readonly writes = createWriteChain({
    write: async () => {
      this.dirty = false; // 先清脏；写着时新 add 会重新置脏，由下一次 save 再写
      await this.storage.writeFile(this.dataUri, JSON.stringify(this.entries));
      this.failure = undefined;
    },
    onError: err => {
      this.dirty = true;
      this.failure = err;
    },
  });

  constructor(
    storage: StorageService,
    dataUri: string,
    private readonly logger?: { warn: (msg: string, ...args: unknown[]) => void },
  ) {
    this.storage = storage;
    this.dataUri = dataUri;
  }

  /** 启动加载（由 apply 调用）；读不懂数据文件时交回给用户看的处理办法与原因 */
  async init(): Promise<TextRef | undefined> {
    let raw: string;
    try {
      raw = (await this.storage.readFile(this.dataUri, 'utf-8')) as string;
    } catch (err) {
      // 文件不存在 = 冷启动，照常落盘
      if (isStorageNotFound(err)) return;
      this.refuse();
      this.logger?.warn(`读取向量数据文件失败，本次运行从空库开始且不再写入该文件: ${this.dataUri}: ${err}`);
      return t('loadFailedReading', { error: textOf(err) });
    }
    try {
      const parsed = JSON.parse(raw);
      // 合法 JSON 但不是数组（被别的东西写过 / 手工改坏）：同样读不懂。
      // 不能把它当 entries 用——size() 会返回 undefined、search() 在 entries[0] 上抛。
      if (!Array.isArray(parsed)) throw new TextError(t('badShape'));
      this.entries = parsed;
    } catch (err) {
      this.refuse();
      this.logger?.warn(`向量数据文件无法解析，本次运行从空库开始且不再写入该文件: ${this.dataUri}: ${err}`);
      return t('loadFailedContent', { error: textOf(err) });
    }
  }

  private refuse() {
    this.writes.refuse();
    this.failure = new TextError(t('loadFailedTitle', { uri: this.dataUri }));
  }

  async size(): Promise<number> {
    return this.entries.length;
  }

  async add(vector: number[], metadata: Record<string, unknown>): Promise<void> {
    this.entries.push({ vector: normalize(vector), metadata });
    this.dirty = true;
  }

  async clear(): Promise<void> {
    this.entries = [];
    this.dirty = true;
    await this.save();
  }

  async list(filter: Record<string, unknown>): Promise<Record<string, unknown>[]> {
    return this.entries.filter(matcher(filter)).map(e => e.metadata);
  }

  async deleteByFilter(filter: Record<string, unknown>): Promise<number> {
    // 空过滤器不删任何东西（防误清全库；与 lancedb 后端保护行为一致）。
    if (Object.keys(filter).length === 0) return 0;
    const before = this.entries.length;
    const matches = matcher(filter);
    this.entries = this.entries.filter(e => !matches(e));
    const deleted = before - this.entries.length;
    if (deleted > 0) this.dirty = true;
    return deleted;
  }

  async search(
    queryVector: number[],
    topK: number,
    filter: Record<string, unknown> = {},
  ): Promise<VectorSearchResult[]> {
    if (this.entries.length === 0) return [];
    const q = normalize(queryVector);

    // 维度不符：疑似更换了 embedding 模型却复用旧库。告警一次（可操作），不匹配项由 dotProduct 返回 -Infinity 自然剔除。
    if (q.length !== this.entries[0].vector.length && !this.warnedDimMismatch) {
      this.warnedDimMismatch = true;
      this.logger?.warn(
        `向量维度不匹配（查询 ${q.length} 维 vs 库 ${this.entries[0].vector.length} 维）：疑似更换了 embedding 模型，记忆召回将失效。请清空向量库（${this.dataUri}）后重建。`,
      );
    }

    const scored = this.entries.filter(matcher(filter)).map(e => ({
      score: dotProduct(q, e.vector),
      metadata: e.metadata,
    }));

    scored.sort((a, b) => b.score - a.score);
    return scored.slice(0, Math.min(topK, scored.length));
  }

  /**
   * 有改动时排一次整库写盘，等到此前排上的写都落定。盘上的不是现在这份库时抛出原因：等的那次写失败了，或数据文件读不懂、这次运行
   * 不写。失败的原因留到下一次写成才清：等着失败那次的在这之前已经接着跑，读得到
   */
  async save(): Promise<void> {
    if (this.dirty) this.writes.request();
    await this.writes.flushed();
    if (this.failure !== undefined) throw this.failure;
  }
}

// ===== 插件入口 =====

// storage 声明为 required 而非 optional：向量全部存在 storage 上的 vectors.json 里，没有 storage
// 连冷启动读取都做不到，更不可能落盘。required 挣到关停次序——消费者先关、提供者后关：app.stop() 与
// 单独停用、热重载唯一的 storage 提供者时都成立，onDispose 的落盘写得进去。
// webui 是 optional：数据文件读不懂时发「需要处理」，不在时只记日志。
const uses = { storage, provide, config, logger, lifecycle, webui: optional(webuiServer) };

export default definePlugin({
  name: '@aalis/plugin-vectorstore-flat',
  displayName: t('displayName'),
  subsystem: 'embedding',
  configSchema,
  uses,
  async apply(caps) {
    const cfg = parseConfig(configSchema, caps.config.use, caps.logger.use);

    // toStorageUri 兼容旧格式「data/vectorstore」
    const dirUri = toStorageUri(cfg.path);
    const dataUri = dirUri.endsWith('/') ? `${dirUri}vectors.json` : `${dirUri}/vectors.json`;
    const store = new FlatVectorStore(caps.storage.use, dataUri, caps.logger.use);
    const failure = await store.init();
    if (failure) {
      caps.webui.use.notify({
        id: 'vectors-load',
        level: 'error',
        title: t('loadFailedTitle', { uri: dataUri }),
        detail: failure,
      });
    }

    caps.logger.use.info(`向量数据库已加载: ${await store.size()} 条记录, 存储 URI=${dataUri}`);

    caps.provide.use(vectorstore, store);

    // 必须 await：onDispose 支持异步（同组 lancedb 就是 await close），
    // void 化会让停机时最后一批向量来不及落盘就退出。
    caps.lifecycle.use.onDispose(async () => {
      await store.save();
    }, 'flat:store.save');
  },
});
